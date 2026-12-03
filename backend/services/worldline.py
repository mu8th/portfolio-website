"""WorldLine demos: the simulator, run in its own process.

Two parts of the page are driven by the sibling project WorldLine
(:data:`config.WORLDLINE_DIR`): the live Raft cluster in the hero, and the bug
hunt in the project section. Both call WorldLine's own JSON API,
``worldline.api.handle(command, payload_json)``, which takes a JSON string and
returns one. Nothing here knows how a simulation works.

The work is CPU-bound pure Python, and the demo server has a single core. Run
in a request thread, a hunt would hold the interpreter lock for as long as it
lasts and stall every other demo on the page. So the simulator lives in one
worker process instead: the operating system shares the core fairly between it
and the web server, and a burst of hunts queues up behind itself rather than
in front of everyone else. Commands and results cross the process boundary as
the JSON strings the API speaks anyway.

Budgets are enforced by the API itself (seed counts, shrink runs, time limits),
so no single call can occupy the worker for long. A worker that dies is
replaced on the next call.
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import logging
import multiprocessing
import sys
import threading
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import Any

from .. import config

logger = logging.getLogger("portfolio-backend.worldline")

#: The commands the page may send. ``handle`` knows a few more; only these are exposed.
COMMANDS = frozenset({"scenarios", "run", "explore", "shrink", "live"})

#: A call that has not answered by then is abandoned (its result is discarded).
CALL_TIMEOUT_S = 30.0

_pool: ProcessPoolExecutor | None = None
_pool_lock = threading.Lock()
_api: Any = None


class WorldLineError(ValueError):
    """The API rejected the request: bad input, an unknown scenario, a budget exceeded."""


def available() -> bool:
    """Is a WorldLine checkout where the configuration says?"""
    return (config.WORLDLINE_DIR / "worldline" / "__init__.py").is_file()


# ── Inside the worker process ─────────────────────────────────────────────


def _load(root: str) -> Any:
    """Import the WorldLine package from its checkout and return ``worldline.api``.

    The checkout is not installed, so the package is loaded by path under its
    own name. Its modules import each other as ``worldline.*``, which works
    once the package is in ``sys.modules``.
    """
    global _api
    if _api is not None:
        return _api
    if "worldline" not in sys.modules:
        package = Path(root) / "worldline"
        spec = importlib.util.spec_from_file_location(
            "worldline", package / "__init__.py", submodule_search_locations=[str(package)]
        )
        if spec is None or spec.loader is None:
            raise RuntimeError(f"cannot load WorldLine from {package}")
        module = importlib.util.module_from_spec(spec)
        sys.modules["worldline"] = module
        try:
            spec.loader.exec_module(module)
        except BaseException:
            del sys.modules["worldline"]  # as the import system does: no half-made package
            raise
    _api = importlib.import_module("worldline.api")
    return _api


def _warm(root: str) -> None:
    """Pool initializer: pay for the imports before the first visitor does.

    A failure here would break the whole pool, so it is left for the first
    call to report instead, as an ordinary error with a reason.
    """
    try:
        _load(root)
    except Exception:  # reported by the first call that needs the package
        pass


def _call(root: str, command: str, payload: str) -> str:
    return _load(root).handle(command, payload)


# ── In the web server ─────────────────────────────────────────────────────


def _get_pool() -> ProcessPoolExecutor:
    global _pool
    with _pool_lock:
        if _pool is None:
            # "spawn", never "fork": the web server has threads, and a forked
            # copy of a process with threads can inherit a lock held forever.
            _pool = ProcessPoolExecutor(
                max_workers=1,
                mp_context=multiprocessing.get_context("spawn"),
                initializer=_warm,
                initargs=(str(config.WORLDLINE_DIR),),
            )
        return _pool


def _discard_pool(broken: ProcessPoolExecutor) -> None:
    global _pool
    with _pool_lock:
        if _pool is broken:
            _pool = None
    broken.shutdown(wait=False, cancel_futures=True)


async def call(command: str, body: dict[str, Any]) -> dict[str, Any]:
    """Run one API command in the worker and return its decoded answer.

    Raises :class:`WorldLineError` when the API rejects the request, and
    ``RuntimeError`` when WorldLine is not installed or the worker failed.
    """
    if command not in COMMANDS:
        raise WorldLineError(f"Unknown command {command!r}.")
    if not available():
        logger.warning("WorldLine checkout not found at %s", config.WORLDLINE_DIR)
        raise RuntimeError("The simulator is not installed on this server.")
    payload = json.dumps(body)
    pool = _get_pool()
    loop = asyncio.get_running_loop()
    try:
        future = loop.run_in_executor(pool, _call, str(config.WORLDLINE_DIR), command, payload)
        answer = await asyncio.wait_for(future, CALL_TIMEOUT_S)
    except BrokenProcessPool as exc:
        _discard_pool(pool)
        raise RuntimeError("The simulation worker stopped. Try again.") from exc
    except asyncio.TimeoutError as exc:
        raise RuntimeError("The simulation took too long to answer. Try again.") from exc
    except Exception as exc:  # the worker raised: WorldLine missing or broken
        logger.exception("worldline %s failed in the worker", command)
        raise RuntimeError("The simulator is not available on this server right now.") from exc
    data = json.loads(answer)
    if isinstance(data, dict) and "error" in data and len(data) == 1:
        raise WorldLineError(str(data["error"]))
    return data


def shutdown() -> None:
    """Stop the worker (on server shutdown, and in tests)."""
    global _pool
    with _pool_lock:
        pool, _pool = _pool, None
    if pool is not None:
        pool.shutdown(wait=True, cancel_futures=True)
