"""Tests for the profiler demo's measurement harness (``services/profiling.py``).

The demo's numbers come from the performance-profiler project's ``@profile``
decorator; these tests cover what the harness adds around it so the page can
draw a run truthfully: call order, queries per call, an output digest, which
CPU readings the clock resolves, a tracer that does not outlive the memory
pass, and passes that other threads disturbed being measured again and
reported per pass.
"""

from __future__ import annotations

import hashlib
import sys
import threading
import tracemalloc
from pathlib import Path

import pytest

# Make the ``backend`` package importable when tests run from the repo root.
ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.services import profiling  # noqa: E402

ALL = sorted(profiling.STEPS)
CALL_ORDER = ["load_orders", "match_vip", "totals_by_day"]


def _by_name(result: dict) -> dict[str, dict]:
    return {f["function_name"]: f for f in result["functions"]}


@pytest.fixture(autouse=True)
def _fresh_cache():
    profiling._cache.clear()
    yield
    profiling._cache.clear()


@pytest.fixture(scope="module")
def runs() -> tuple[dict, dict]:
    """The first run and the fully fixed run, measured once for this module."""
    profiling._cache.clear()
    return profiling.run_benchmark([]), profiling.run_benchmark(ALL)


def test_each_run_reports_call_order_and_queries_per_call(runs) -> None:
    before, after = runs
    assert before["order"] == after["order"] == CALL_ORDER
    slow, fast = _by_name(before), _by_name(after)
    assert slow["load_orders"]["queries"] == profiling.ORDERS + 1  # one, then one per order
    assert fast["load_orders"]["queries"] == 1  # one JOIN
    for name in ("match_vip", "totals_by_day"):
        assert slow[name]["queries"] == fast[name]["queries"] == 0
    assert all(f["action"] and f["fix"] and f["problem"] for f in before["functions"])


def test_the_fixes_leave_the_report_output_unchanged(runs) -> None:
    before, after = runs
    assert before["output"] == after["output"]
    assert before["output"]["orders"] == profiling.ORDERS
    assert len(before["output"]["digest"]) == 16


def test_output_digest_covers_rows_vip_count_and_totals() -> None:
    rows = [(1, 2, 3, 400, "customer-2")]
    base = profiling.report_output(rows, 1, {3: 400})
    assert profiling.report_output(list(rows), 1, {3: 400}) == base
    assert profiling.report_output(rows, 0, {3: 400})["digest"] != base["digest"]
    assert profiling.report_output(rows, 1, {3: 401})["digest"] != base["digest"]
    other_name = [(1, 2, 3, 400, "customer-3")]
    assert profiling.report_output(other_name, 1, {3: 400})["digest"] != base["digest"]


def test_cpu_split_is_claimed_only_where_the_clock_resolves_it(runs) -> None:
    step_ms = runs[0]["cpu_clock_step_ms"]
    assert 0 < step_ms <= 250
    for result in runs:
        # The page states this threshold; it must be the one the split was judged by.
        threshold = result["cpu_resolved_ms"]
        assert threshold == pytest.approx(profiling.CPU_RESOLVED_STEPS * step_ms)
        for f in result["functions"]:
            resolved = f["avg_wall_time_ms"] >= threshold
            assert f["cpu_resolved"] is resolved
            assert (f["waiting_pct"] is None) is (not resolved)
    # The N+1 loop is long enough on every clock, and mostly waiting.
    slow = _by_name(runs[0])["load_orders"]
    assert slow["cpu_resolved"] and slow["waiting_pct"] > 50


def test_memory_pass_does_not_leave_tracemalloc_running() -> None:
    if tracemalloc.is_tracing():
        pytest.skip("tracemalloc was already running in this process")
    result = profiling.run_benchmark(ALL)
    assert not tracemalloc.is_tracing()
    assert _by_name(result)["load_orders"]["memory_kb"] > 0  # the rows it returns
    # A tracer somebody else started is left alone.
    tracemalloc.start()
    try:
        profiling._cache.clear()
        profiling.run_benchmark(ALL)
        assert tracemalloc.is_tracing()
    finally:
        tracemalloc.stop()


def test_disturbed_needs_other_threads_cpu_beyond_clock_rounding() -> None:
    tick = 0.015625  # Windows advances process_time in 15.6 ms steps
    assert not profiling.disturbed(0.0, 0.0, 0.5, tick)
    assert not profiling.disturbed(2 * tick, 0.0, 0.5, tick)  # within rounding
    assert profiling.disturbed(3 * tick, 0.0, 0.5, tick)
    fine = 1e-7  # Linux: a fraction of a microsecond
    assert not profiling.disturbed(0.020, 0.0, 1.0, fine)  # under 5% of the call
    assert profiling.disturbed(0.060, 0.0, 1.0, fine)
    assert not profiling.disturbed(0.300, 0.300, 1.0, fine)  # all of it this thread's


def test_another_threads_cpu_is_caught_in_a_real_pass() -> None:
    stop = threading.Event()
    block = b"x" * (8 << 20)

    def burn() -> None:
        # hashlib releases the GIL while it hashes, so this thread burns CPU
        # alongside the measured one instead of merely taking turns with it.
        while not stop.is_set():
            hashlib.sha256(block).digest()

    worker = threading.Thread(target=burn, daemon=True)
    worker.start()
    try:
        noisy = profiling._measure(frozenset(), memory=False)
    finally:
        stop.set()
        worker.join()
    assert noisy.disturbed > 0


def _fake_passes(monkeypatch, counts: list[int]) -> list[int]:
    made: list[int] = []
    pending = iter(counts)

    def fake(fixes: frozenset[str], memory: bool) -> profiling._Measurement:
        made.append(next(pending))
        return profiling._Measurement(results={}, order=[], queries={}, output={},
                                      disturbed=made[-1])

    monkeypatch.setattr(profiling, "_measure", fake)
    monkeypatch.setattr(profiling, "RETRY_PAUSE_S", 0)
    return made


def test_disturbed_passes_are_measured_again_until_clean(monkeypatch) -> None:
    made = _fake_passes(monkeypatch, [3, 1, 0])
    best, attempts = profiling._settled(frozenset(), memory=False)
    assert attempts == 3 and best.disturbed == 0 and made == [3, 1, 0]


def test_after_the_last_attempt_the_least_disturbed_pass_is_kept(monkeypatch) -> None:
    _fake_passes(monkeypatch, [2, 1, 3])
    best, attempts = profiling._settled(frozenset(), memory=False)
    assert attempts == profiling.ATTEMPTS and best.disturbed == 1


def test_a_clean_first_pass_is_not_repeated(monkeypatch) -> None:
    made = _fake_passes(monkeypatch, [0, 5])
    best, attempts = profiling._settled(frozenset(), memory=False)
    assert attempts == 1 and best.disturbed == 0 and made == [0]


def test_a_run_that_never_got_a_clean_pass_says_so(monkeypatch) -> None:
    monkeypatch.setattr(profiling, "disturbed", lambda *args: True)
    monkeypatch.setattr(profiling, "RETRY_PAUSE_S", 0)
    result = profiling.run_benchmark(ALL)
    assert result["attempts"] == profiling.ATTEMPTS
    assert result["disturbed"] is True
    assert result["memory_disturbed"] is True


def test_timing_and_memory_passes_report_disturbance_apart(monkeypatch) -> None:
    if tracemalloc.is_tracing():
        pytest.skip("tracemalloc was already running in this process")
    # tracemalloc runs only during the memory pass, so this disturbs that pass alone,
    # and the CPU times, which come from the timing pass, must not be flagged.
    monkeypatch.setattr(profiling, "disturbed", lambda *args: tracemalloc.is_tracing())
    monkeypatch.setattr(profiling, "RETRY_PAUSE_S", 0)
    result = profiling.run_benchmark(ALL)
    assert result["disturbed"] is False and result["attempts"] == 1
    assert result["memory_disturbed"] is True


def test_concurrent_requests_for_one_fix_set_share_one_measurement(monkeypatch) -> None:
    monkeypatch.setattr(profiling, "disturbed", lambda *args: False)
    real = profiling._measure
    passes: list[bool] = []

    def counted(fixes: frozenset[str], memory: bool) -> profiling._Measurement:
        passes.append(memory)
        return real(fixes, memory)

    monkeypatch.setattr(profiling, "_measure", counted)
    results: list[dict] = []
    threads = [threading.Thread(target=lambda: results.append(profiling.run_benchmark(ALL)))
               for _ in range(3)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert passes.count(False) == 1 and passes.count(True) == 1
    assert sorted(r["cached"] for r in results) == [False, True, True]
    assert len({r["output"]["digest"] for r in results}) == 1


def test_a_reused_result_says_how_old_it_is() -> None:
    first = profiling.run_benchmark(ALL)
    assert first["cached"] is False and first["age_s"] == 0.0
    stamp, value = profiling._cache[tuple(ALL)]
    profiling._cache[tuple(ALL)] = (stamp - 12.5, value)
    again = profiling.run_benchmark(ALL)
    assert again["cached"] is True and 12.5 <= again["age_s"] < 20
    assert again["output"] == first["output"]
    profiling._cache[tuple(ALL)] = (stamp - profiling.CACHE_TTL_S - 1, value)
    assert profiling.run_benchmark(ALL)["cached"] is False
