"""Tests for what the FaultLine demo page reads from the chaos service.

The page draws each run as a recording, so besides the saved result it needs
the experiment's schedule before any data arrives, the parameters of each
fault, the kill and restart moments of a process-kill run, and how long an
in-flight run has been going. A run that never ends must not hold the
one-run-at-a-time lock for every later visitor.

Run from the ``portfolio-website`` directory:

    python -m pytest backend/tests -q
"""

from __future__ import annotations

import asyncio
import sys
import time
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.services import chaos  # noqa: E402


def _kill_run_events() -> list[dict]:
    """Events as FaultLine emits them for a process kill with a supervisor restart."""
    t = 1_000.0
    return [
        {"ts": t, "phase": "baseline", "message": "baseline window (2s)"},
        {"ts": t + 0.03, "phase": "baseline", "ok": True, "latency_ms": 31.0,
         "message": "POST http://127.0.0.1:9/api/orders -> 201 31.0ms"},
        {"ts": t + 2.5, "phase": "fault", "message": "target process 4242 terminated"},
        {"ts": t + 2.5, "phase": "fault", "message": "injecting process_kill for 6s",
         "fault": "process_kill", "proxy_port": None},
        {"ts": t + 2.6, "phase": "fault", "ok": False, "latency_ms": None,
         "message": "POST http://127.0.0.1:9/api/orders -> ERR"},
        {"ts": t + 4.7, "phase": "fault", "message": "target restarted (pid 4343)"},
        {"ts": t + 8.5, "phase": "recovery", "message": "recovery window (3s)"},
    ]


def test_kill_and_restart_lines_are_marked() -> None:
    events = [chaos._annotate(dict(e)) for e in _kill_run_events()]
    marks = [(e["message"], e.get("mark")) for e in events if e.get("mark")]
    assert marks == [
        ("target process 4242 terminated", "kill"),
        ("target restarted (pid 4343)", "restart"),
    ]
    # Probe samples keep their endpoint tag and never get a mark.
    probes = [e for e in events if "ok" in e]
    assert [e["probe"] for e in probes] == ["orders", "orders"]
    assert all("mark" not in e for e in probes)
    # Marking is idempotent, so saved runs can be annotated again when read.
    assert [chaos._annotate(dict(e)) for e in events] == events


def test_status_reports_the_schedule_and_what_each_fault_injects() -> None:
    data = chaos.status("latency", False)
    assert data["plan"] == {"baseline_s": 2.5, "recovery_s": 3.0, "interval_s": 0.4}
    latency = data["scenarios"]["latency"]["fault"]
    assert latency["type"] == "network_delay" and latency["duration_s"] == 6
    assert latency["params"]["latency_ms"] == 250 and latency["params"]["jitter_ms"] == 50
    assert data["scenarios"]["cpu"]["fault"]["params"]["workers"] == 8
    assert data["scenarios"]["kill"]["fault"]["params"]["restart_after_s"] == 0
    # The response is a copy: changing it cannot change the experiment.
    latency["params"]["latency_ms"] = 1
    assert chaos.SCENARIOS["latency"]["fault"]["params"]["latency_ms"] == 250


def test_schedule_matches_the_experiment_that_runs() -> None:
    if not (chaos.config.FAULTLINE_PKG / "__init__.py").is_file():
        pytest.skip("faultline checkout not present")
    pytest.importorskip("httpx")
    plan = chaos.status()["plan"]
    spec = chaos._spec("cpu", False)
    assert spec.windows.baseline_s == plan["baseline_s"]
    assert spec.windows.recovery_s == plan["recovery_s"]
    assert {p.interval_s for p in spec.probes} == {plan["interval_s"]}


def test_saved_runs_are_marked_when_read(monkeypatch: pytest.MonkeyPatch) -> None:
    saved = {"scenario": "kill", "mitigation": True, "finished_at": 1_000.0,
             "report": {"verdict": "pass"}, "probe_stats": {}, "events": _kill_run_events()}
    monkeypatch.setattr(chaos, "_last", {"kill:fixed": saved})
    last = chaos.status("kill", True)["last"]
    assert [e.get("mark") for e in last["events"] if e.get("mark")] == ["kill", "restart"]
    assert all("mark" not in e for e in saved["events"])  # the store itself is untouched


def test_an_in_flight_run_reports_how_long_it_has_been_going(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    meta = {"scenario": "latency", "mitigation": False, "run_id": "abc",
            "started_at": time.time() - 42}
    monkeypatch.setattr(chaos, "_run", {"meta": meta, "frames": [], "events": [], "done": False})
    data = chaos.status("cpu", False)
    assert data["busy"] is True
    assert data["running"]["scenario"] == "latency"
    assert 41 <= data["running"]["elapsed_s"] <= 60

    # A second visitor asking to run gets the same answer instead of a new run.
    answer = asyncio.run(chaos.start_run("cpu", False))
    assert answer["started"] is False and answer["busy"] is True
    assert answer["running"]["run_id"] == "abc" and answer["running"]["elapsed_s"] >= 41
    assert "elapsed_s" not in meta  # the stream's start frame keeps its own shape

    monkeypatch.setattr(chaos, "_run", {**chaos._run, "done": True})
    assert chaos.status("cpu", False)["running"] is None


class _RunnerThatNeverFinishes:
    """Stands in for FaultLine's ExperimentRunner when its teardown hangs."""

    def __init__(self, spec: object, on_event, base_dir: object = None) -> None:
        self._emit = on_event

    async def run(self) -> None:
        self._emit({"ts": time.time(), "phase": "baseline", "message": "baseline window (2s)"})
        await asyncio.sleep(3600)


def test_a_run_that_never_finishes_is_stopped_and_frees_the_server(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(chaos, "RUN_DEADLINE_S", 0.2)
    monkeypatch.setattr(chaos, "_get_pkg", lambda: None)
    monkeypatch.setattr(chaos, "_spec", lambda scenario, mitigation: None)
    engine = types.SimpleNamespace(ExperimentRunner=_RunnerThatNeverFinishes)
    monkeypatch.setitem(sys.modules, "faultline.engine", engine)
    monkeypatch.setattr(chaos, "_run", None)
    monkeypatch.setattr(chaos, "_last", {})
    saved: list[dict] = []
    monkeypatch.setattr(chaos, "_save_store", saved.append)

    async def watch_one_run() -> list[dict]:
        queue = chaos.subscribe()
        try:
            assert (await chaos.start_run("latency", False))["started"] is True
            frames = [await asyncio.wait_for(queue.get(), 5)]
            while frames[-1]["type"] != "final":
                frames.append(await asyncio.wait_for(queue.get(), 5))
            return frames
        finally:
            chaos.unsubscribe(queue)

    started = time.monotonic()
    frames = asyncio.run(watch_one_run())
    assert time.monotonic() - started < 5
    assert [f["type"] for f in frames] == ["start", "event", "final"]
    final = frames[-1]
    assert final["report"] is None
    assert final["error"] == "it had not finished after 0.2 s, so the server stopped it"
    # The lock is free again, and nothing was saved over the last good run.
    assert chaos.status("latency", False)["busy"] is False
    assert saved == []
