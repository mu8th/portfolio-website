"""WorldLine demo: the simulator, run in its own process.

The WorldLine section of the page (the bug hunt, and the failing timeline cut
down to what causes it) is driven by the sibling project WorldLine
(:data:`config.WORLDLINE_DIR`). It calls WorldLine's own JSON API,
``worldline.api.handle(command, payload_json)``, which takes a JSON string and
returns one. Nothing here knows how a simulation works.

The work is CPU-bound pure Python, so it runs in a worker process of its own;
:mod:`backend.services.engine` explains why and does the running.
"""

from __future__ import annotations

from typing import Any

from .. import config
from .engine import Engine

#: The commands the page may send. ``handle`` knows a few more; only these are exposed.
COMMANDS = frozenset({"scenarios", "explore", "shrink"})

#: A call that has not answered by then is abandoned (its result is discarded).
CALL_TIMEOUT_S = 30.0


class WorldLineError(ValueError):
    """The API rejected the request: bad input, an unknown scenario, a budget exceeded."""


_engine = Engine("worldline", lambda: config.WORLDLINE_DIR, COMMANDS, CALL_TIMEOUT_S,
                 "simulator", WorldLineError)


def available() -> bool:
    """Is a WorldLine checkout where the configuration says?"""
    return _engine.available()


async def call(command: str, body: dict[str, Any]) -> dict[str, Any]:
    """Run one API command in the worker and return its decoded answer.

    Raises :class:`WorldLineError` when the API rejects the request, and
    ``RuntimeError`` when WorldLine is not installed or the worker failed.
    """
    return await _engine.call(command, body)


def shutdown() -> None:
    """Stop the worker (on server shutdown, and in tests)."""
    _engine.shutdown()
