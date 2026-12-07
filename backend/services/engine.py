"""Run a sibling project's JSON API in a process of its own.

Two of the projects on the page, WorldLine and ScanLine, are pure-Python
packages that expose the same shape of API: ``api.handle(command, json)``
returns a JSON string. Both do CPU-bound work, and the demo server has a
single core. Run in a request thread, a bug hunt or a compilation would hold
the interpreter lock for as long as it lasts and stall every other demo on the
page.

So each package lives in one worker process instead. The operating system
shares the core fairly between it and the web server, and a burst of requests
queues up behind itself rather than in front of everyone else. Commands and
results cross the process boundary as the JSON strings the API speaks anyway.

Budgets are enforced by the APIs themselves (seed counts, program sizes, time
limits), so no single call can occupy a worker for long. A worker that dies is
replaced on the next call.
"""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import json
import logging
import multiprocessing
import sys
import threading
from collections.abc import Callable
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import Any

logger = logging.getLogger("portfolio-backend.engine")

# ── Inside the worker process ─────────────────────────────────────────────

_apis: dict[str, Any] = {}


def _load(root: str, package: str) -> Any:
    """Import ``package`` from its checkout and return its ``api`` module.

    The checkout is not installed, so the package is loaded by path under its
    own name. Its modules import each other as ``<package>.*``, which works
    once the package is in ``sys.modules``.
    """
    api = _apis.get(package)
    if api is not None:
        return api
    if package not in sys.modules:
        directory = Path(root) / package
        spec = importlib.util.spec_from_file_location(
            package, directory / "__init__.py", submodule_search_locations=[str(directory)]
        )
        if spec is None or spec.loader is None:
            raise RuntimeError(f"cannot load {package} from {directory}")
        module = importlib.util.module_from_spec(spec)
        sys.modules[package] = module
        try:
            spec.loader.exec_module(module)
        except BaseException:
            del sys.modules[package]  # as the import system does: no half-made package
            raise
    api = importlib.import_module(f"{package}.api")
    _apis[package] = api
    return api


def _warm(root: str, package: str) -> None:
    """Pool initializer: pay for the imports before the first visitor does.

    A failure here would break the whole pool, so it is left for the first
    call to report instead, as an ordinary error with a reason.
    """
    try:
        _load(root, package)
    except Exception:  # reported by the first call that needs the package
        pass


def _call(root: str, package: str, command: str, payload: str) -> str:
    return _load(root, package).handle(command, payload)


# ── In the web server ─────────────────────────────────────────────────────


class Engine:
    """One sibling package, its worker process, and the commands the page may send."""

    def __init__(self, package: str, root: Callable[[], Path], commands: frozenset[str],
                 timeout_s: float, noun: str, rejected: type[ValueError]) -> None:
        self.package = package
        self._root = root
        self.commands = commands
        self.timeout_s = timeout_s
        #: What to call it in messages a visitor may see: "simulator", "compiler".
        self.noun = noun
        #: Raised when the API itself rejects a request.
        self.rejected = rejected
        self._pool: ProcessPoolExecutor | None = None
        self._lock = threading.Lock()

    def available(self) -> bool:
        """Is the package's checkout where the configuration says?"""
        return (self._root() / self.package / "__init__.py").is_file()

    def _get_pool(self) -> ProcessPoolExecutor:
        with self._lock:
            if self._pool is None:
                # "spawn", never "fork": the web server has threads, and a forked
                # copy of a process with threads can inherit a lock held forever.
                self._pool = ProcessPoolExecutor(
                    max_workers=1,
                    mp_context=multiprocessing.get_context("spawn"),
                    initializer=_warm,
                    initargs=(str(self._root()), self.package),
                )
            return self._pool

    def _discard_pool(self, broken: ProcessPoolExecutor) -> None:
        with self._lock:
            if self._pool is broken:
                self._pool = None
        broken.shutdown(wait=False, cancel_futures=True)

    async def call(self, command: str, body: dict[str, Any]) -> dict[str, Any]:
        """Run one API command in the worker and return its decoded answer.

        Raises ``self.rejected`` when the API rejects the request, and
        ``RuntimeError`` when the package is not installed or the worker failed.
        """
        if command not in self.commands:
            raise self.rejected(f"Unknown command {command!r}.")
        if not self.available():
            logger.warning("%s checkout not found at %s", self.package, self._root())
            raise RuntimeError(f"The {self.noun} is not installed on this server.")
        payload = json.dumps(body)
        pool = self._get_pool()
        loop = asyncio.get_running_loop()
        try:
            future = loop.run_in_executor(pool, _call, str(self._root()), self.package,
                                          command, payload)
            answer = await asyncio.wait_for(future, self.timeout_s)
        except BrokenProcessPool as exc:
            self._discard_pool(pool)
            raise RuntimeError(f"The {self.noun}'s worker stopped. Try again.") from exc
        except TimeoutError as exc:
            raise RuntimeError(f"The {self.noun} took too long to answer. Try again.") from exc
        except Exception as exc:  # the worker raised: the package is missing or broken
            logger.exception("%s %s failed in the worker", self.package, command)
            raise RuntimeError(
                f"The {self.noun} is not available on this server right now.") from exc
        data = json.loads(answer)
        if isinstance(data, dict) and "error" in data and len(data) == 1:
            raise self.rejected(str(data["error"]))
        return data

    def shutdown(self) -> None:
        """Stop the worker (on server shutdown, and in tests)."""
        with self._lock:
            pool, self._pool = self._pool, None
        if pool is not None:
            pool.shutdown(wait=True, cancel_futures=True)
