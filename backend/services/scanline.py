"""ScanLine demo: the compiler, run in its own process.

The hero of the page and the ScanLine section are drawn by programs compiled
with the sibling project ScanLine (:data:`config.SCANLINE_DIR`): a small
shading language and an optimizing compiler that emits WebAssembly. This
module calls ScanLine's own JSON API, ``scanline.api.handle``.

Only the compiling happens here. The WebAssembly it produces runs in the
visitor's browser, on their processor, so a frame costs this server nothing
and a compilation costs tens of milliseconds. The compiler is pure Python and
standard library only, and it runs in a worker process so it never holds the
web server's interpreter lock (see :mod:`backend.services.engine`).
"""

from __future__ import annotations

from typing import Any

from .. import config
from .engine import Engine

#: The commands the page may send.
COMMANDS = frozenset({"gallery", "built", "compile", "check"})

#: A call that has not answered by then is abandoned. The API bounds a
#: compilation at 8 s and a reference check at about a second.
CALL_TIMEOUT_S = 20.0


class ScanLineError(ValueError):
    """The API rejected the request: a bad field, an unknown program or option."""


_engine = Engine("scanline", lambda: config.SCANLINE_DIR, COMMANDS, CALL_TIMEOUT_S,
                 "compiler", ScanLineError)


def available() -> bool:
    """Is a ScanLine checkout where the configuration says?"""
    return _engine.available()


async def call(command: str, body: dict[str, Any]) -> dict[str, Any]:
    """Run one API command in the worker and return its decoded answer.

    A program that does not compile is an ordinary answer (``{"ok": false,
    "error": ...}``), not an exception: the page's editor sends half-typed
    programs constantly. :class:`ScanLineError` means the request itself was
    malformed; ``RuntimeError`` means ScanLine is not installed or the worker
    failed.
    """
    return await _engine.call(command, body)


def shutdown() -> None:
    """Stop the worker (on server shutdown, and in tests)."""
    _engine.shutdown()
