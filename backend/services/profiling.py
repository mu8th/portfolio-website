"""Measure, fix, measure: the profiler demo, driven by the real ``@profile``.

The performance-profiler project's decorator (:data:`config.PROFILER_LIB`)
records CPU time, wall time and net memory growth per call. This service uses
it on a small order-report workload with three classic backend slowdowns, each
paired with its fix:

* ``load_orders``: an N+1 query loop, fixed with one JOIN. SQLite runs
  in-process here, so the network round trip a database server adds to every
  query is modeled with a 0.1 ms sleep per query (:data:`ROUND_TRIP_S`). That
  makes N+1 what it is in production: a wall-time problem with little CPU,
  which is exactly what the profiler's CPU-versus-wall columns show.
* ``match_vip``: membership tests against a list, fixed with a set.
* ``totals_by_day``: a full scan of every order per day, fixed with one pass.

A visitor profiles the report, applies the fix for the hottest function, and
profiles again, so the demo shows the before/after a performance change is
judged by. Every number is measured on the server for that request.

Besides the profiler's own figures, each run reports three things the page
needs to draw it truthfully: the order the functions were called in, how many
database queries each one issued, and a digest of what the report computed, so
"the fix did not change the answer" is checked on every run instead of claimed.

Each run decorates fresh wrappers, so measurements never accumulate across
visitors, and runs are serialized because the decorator reads process CPU time.
Three things would still blur the numbers, and each is handled here:

* The decorator starts ``tracemalloc`` on a memory-tracking call and never
  stops it. Left on, it slows every later timing pass in the process (the fast
  variants two to four times), so the memory pass stops it again.
* ``process_time``, which the decorator reads, counts every thread of the
  server, so a request for another demo running at the same moment would be
  booked as this report's CPU time; tracemalloc likewise books other threads'
  allocations to the call it is measuring. Each call is also timed on this
  thread's own CPU clock; a pass in which other threads used the CPU is
  measured again, up to :data:`ATTEMPTS` times, and the response says, for the
  timing pass and the memory pass separately, if none was clean.
* Where the CPU clock is coarse (Windows advances it every 15.6 ms), a short
  call has no meaningful CPU reading. Such a function is marked unresolved and
  no CPU/waiting split is claimed for it.

Results are cached briefly per fix set to keep the shared server responsive.
"""

from __future__ import annotations

import hashlib
import importlib.util
import random
import sqlite3
import threading
import time
import tracemalloc
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from .. import config

#: Workload size: orders, customers, VIP customers, days covered.
ORDERS, CUSTOMERS, VIPS, DAYS = 1_000, 4_000, 2_000, 365
#: Each step runs this many times per measurement for stable averages.
REPEAT = 2
#: Modeled network round trip per database query (seconds).
ROUND_TRIP_S = 0.0001
#: Seconds a result is reused for the same fix set.
CACHE_TTL_S = 60.0
#: A function's CPU reading counts as resolved when its wall time spans at
#: least this many steps of the CPU clock (see :func:`cpu_clock_step`).
CPU_RESOLVED_STEPS = 10
#: Passes that other threads disturbed are measured again, up to this many
#: passes in all, with a pause in between so the other work can finish.
ATTEMPTS = 3
RETRY_PAUSE_S = 0.25

STEPS: dict[str, dict[str, str]] = {
    "load_orders": {
        "problem": "It runs one SELECT for the orders, then one more per order to fetch "
                   "its customer: the N+1 pattern.",
        "fix": "One JOIN fetches every order with its customer.",
        "action": "Use one JOIN",
    },
    "match_vip": {
        "problem": f"It tests `customer_id in vips` against a list of {VIPS:,} customers "
                   "for every order.",
        "fix": "A set makes each membership test constant-time.",
        "action": "Use a set",
    },
    "totals_by_day": {
        "problem": f"It rescans all {ORDERS:,} orders once for each of the {DAYS} days.",
        "fix": "One pass over the orders adds each one to its day's total.",
        "action": "Total in one pass",
    },
}

_lib: Any = None
_run_lock = threading.Lock()
_cache: dict[tuple[str, ...], tuple[float, dict[str, Any]]] = {}
#: Queries issued through :func:`_query` since the process started. Only read
#: as a difference around one call, and benchmark runs hold :data:`_run_lock`.
_queries = 0
_cpu_step: float | None = None


def _get_lib() -> Any:
    """Load the performance-profiler library by path once and cache it."""
    global _lib
    if _lib is None:
        spec = importlib.util.spec_from_file_location("perf_profiler_lib", str(config.PROFILER_LIB))
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Cannot load profiler lib from {config.PROFILER_LIB}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _lib = module
    return _lib


def cpu_clock_step() -> float:
    """Smallest step the profiler's CPU clock takes on this machine, in seconds.

    The decorator reads CPU time from ``time.process_time``. Linux advances
    that clock in fractions of a microsecond; Windows advances it once per
    scheduler tick (about 15.6 ms), so there a call shorter than a few ticks
    has no meaningful CPU reading. The step is measured once, by spinning until
    the clock has moved three times and keeping the smallest move.
    """
    global _cpu_step
    if _cpu_step is None:
        moves: list[float] = []
        deadline = time.perf_counter() + 0.25
        last = time.process_time()
        while len(moves) < 3 and time.perf_counter() < deadline:
            now = time.process_time()
            if now > last:
                moves.append(now - last)
                last = now
        # A clock that never moved in a quarter second resolves nothing here.
        _cpu_step = min(moves) if moves else 0.25
    return _cpu_step


# ── The workload ──────────────────────────────────────────────────────────


def _database() -> tuple[sqlite3.Connection, list[int]]:
    """Build a seeded in-memory shop database (deterministic across runs)."""
    rng = random.Random(7)
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT)")
    conn.execute(
        "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, day INTEGER, "
        "total_cents INTEGER)"
    )
    conn.executemany(
        "INSERT INTO customers VALUES (?, ?)",
        [(i, f"customer-{i}") for i in range(1, CUSTOMERS + 1)],
    )
    conn.executemany(
        "INSERT INTO orders VALUES (?, ?, ?, ?)",
        [
            (i, rng.randint(1, CUSTOMERS), rng.randint(1, DAYS), rng.randint(500, 50_000))
            for i in range(1, ORDERS + 1)
        ],
    )
    vips = rng.sample(range(1, CUSTOMERS + 1), VIPS)
    return conn, vips


def _query(conn: sqlite3.Connection, sql: str, params: tuple = ()) -> list[tuple]:
    """Run one query, paying the modeled network round trip."""
    global _queries
    _queries += 1
    time.sleep(ROUND_TRIP_S)
    return conn.execute(sql, params).fetchall()


def load_orders_slow(conn: sqlite3.Connection) -> list[tuple[Any, ...]]:
    rows = _query(conn, "SELECT id, customer_id, day, total_cents FROM orders")
    out = []
    for order_id, customer_id, day, total in rows:
        name = _query(conn, "SELECT name FROM customers WHERE id = ?", (customer_id,))[0][0]
        out.append((order_id, customer_id, day, total, name))
    return out


def load_orders_fast(conn: sqlite3.Connection) -> list[tuple[Any, ...]]:
    return _query(
        conn,
        "SELECT o.id, o.customer_id, o.day, o.total_cents, c.name "
        "FROM orders o JOIN customers c ON c.id = o.customer_id ORDER BY o.id",
    )


def match_vip_slow(rows: list[tuple], vips: list[int]) -> int:
    return sum(1 for row in rows if row[1] in vips)


def match_vip_fast(rows: list[tuple], vips: list[int]) -> int:
    vip_set = set(vips)
    return sum(1 for row in rows if row[1] in vip_set)


def totals_by_day_slow(rows: list[tuple]) -> dict[int, int]:
    totals = {}
    for day in range(1, DAYS + 1):
        totals[day] = sum(row[3] for row in rows if row[2] == day)
    return totals


def totals_by_day_fast(rows: list[tuple]) -> dict[int, int]:
    totals = dict.fromkeys(range(1, DAYS + 1), 0)
    for row in rows:
        totals[row[2]] += row[3]
    return totals


_IMPLS: dict[str, tuple[Callable[..., Any], Callable[..., Any]]] = {
    "load_orders": (load_orders_slow, load_orders_fast),
    "match_vip": (match_vip_slow, match_vip_fast),
    "totals_by_day": (totals_by_day_slow, totals_by_day_fast),
}


def _named(name: str, fn: Callable[..., Any]) -> Callable[..., Any]:
    """Give the slow and fast variants one public name in the profile."""

    def step(*args: Any) -> Any:
        return fn(*args)

    step.__name__ = step.__qualname__ = name
    return step


def report_output(rows: list[tuple], vip_orders: int, totals: dict[int, int]) -> dict[str, Any]:
    """Summarize what the report computed, with a digest of all of it.

    The digest covers every order row, the VIP count and every day's total, so
    two runs share it only if they produced the same report.
    """
    body = repr((rows, vip_orders, sorted(totals.items()))).encode("utf-8")
    return {
        "orders": len(rows),
        "vip_orders": vip_orders,
        "revenue_cents": sum(totals.values()),
        "digest": hashlib.sha256(body).hexdigest()[:16],
    }


def disturbed(process_cpu: float, thread_cpu: float, wall: float, step: float) -> bool:
    """Whether other threads used the CPU during one call, enough to matter.

    ``process_time`` (what the decorator reads) counts every thread of the
    process; ``thread_time`` counts only the calling thread, so the difference
    is other threads' work that would be booked as this call's CPU time. Two
    clock steps of slack absorb the coarse clock's rounding, and a gap under 5%
    of the call's wall time cannot move its CPU/waiting split by more than that.
    """
    return process_cpu - thread_cpu > max(2 * step, 0.05 * wall)


@dataclass
class _Measurement:
    """One pass over the report with freshly decorated steps."""

    results: dict[str, Any]   # function name -> the profiler's ProfileResult
    order: list[str]          # function names in the order they were first called
    queries: dict[str, int]   # database queries one call of each function issued
    output: dict[str, Any]    # what the report computed (see report_output)
    disturbed: int            # calls during which other threads used the CPU


def _measure(fixes: frozenset[str], memory: bool) -> _Measurement:
    """Run the report with fresh decorated steps and record what happened."""
    lib = _get_lib()
    steps = {
        name: lib.profile(_named(name, impls[1] if name in fixes else impls[0]), memory=memory)
        for name, impls in _IMPLS.items()
    }
    calls = 1 if memory else REPEAT
    step = cpu_clock_step()
    order: list[str] = []
    queries = dict.fromkeys(steps, 0)
    noisy = 0

    def call(name: str, *args: Any) -> Any:
        # Bookkeeping sits outside the decorated step, so it is not timed.
        nonlocal noisy
        if name not in order:
            order.append(name)
        issued = _queries
        wall, every, own = time.perf_counter(), time.process_time(), time.thread_time()
        value = steps[name](*args)
        own = time.thread_time() - own
        every = time.process_time() - every
        wall = time.perf_counter() - wall
        queries[name] += _queries - issued
        if disturbed(every, own, wall, step):
            noisy += 1
        return value

    tracing = tracemalloc.is_tracing()
    conn, vips = _database()
    try:
        for _ in range(calls):
            rows = call("load_orders", conn)
            vip_orders = call("match_vip", rows, vips)
            totals = call("totals_by_day", rows)
    finally:
        conn.close()
        if memory and not tracing:
            # The decorator never stops the tracer it started; see the module notes.
            tracemalloc.stop()
    return _Measurement(
        results={name: next(iter(lib.get_profiler_data(fn).values()))
                 for name, fn in steps.items()},
        order=order,
        queries={name: count // calls for name, count in queries.items()},
        output=report_output(rows, vip_orders, totals),
        disturbed=noisy,
    )


def _settled(fixes: frozenset[str], memory: bool) -> tuple[_Measurement, int]:
    """Measure until a pass is undisturbed, up to :data:`ATTEMPTS` passes.

    Returns the least disturbed pass and how many passes were made.
    """
    best = _measure(fixes, memory)
    attempts = 1
    while best.disturbed and attempts < ATTEMPTS:
        time.sleep(RETRY_PAUSE_S)
        attempts += 1
        measured = _measure(fixes, memory)
        if measured.disturbed < best.disturbed:
            best = measured
    return best, attempts


def _reusable(key: tuple[str, ...]) -> dict[str, Any] | None:
    """Return the cached result for ``key`` if it is still fresh, with its age."""
    cached = _cache.get(key)
    if cached is None:
        return None
    age = time.monotonic() - cached[0]
    if age >= CACHE_TTL_S:
        return None
    return {**cached[1], "cached": True, "age_s": round(max(0.0, age), 1)}


def run_benchmark(fixes: list[str] | tuple[str, ...] = ()) -> dict[str, Any]:
    """Profile the order report with the given steps fixed.

    Args:
        fixes: Step names (see :data:`STEPS`) whose fast variant to use.

    Returns:
        Per-function CPU, wall and memory measurements with the queries each
        call issued, the order the functions ran in, the hot path, the next
        suggested fix, the total report time, a digest of the report's output,
        the shortest call whose CPU time is split from its waiting
        (``cpu_resolved_ms``), whether other work on the server disturbed the
        timing pass
        (``disturbed``) or the memory pass (``memory_disturbed``), and how
        long ago the measurement was taken.

    Raises:
        ValueError: If ``fixes`` names an unknown step.
    """
    unknown = set(fixes) - set(STEPS)
    if unknown:
        raise ValueError("Unknown step: " + ", ".join(sorted(unknown)))
    key = tuple(sorted(set(fixes)))
    reused = _reusable(key)
    if reused is not None:
        return reused

    with _run_lock:
        # Another request may have measured this fix set while this one waited.
        reused = _reusable(key)
        if reused is not None:
            return reused
        step_ms = cpu_clock_step() * 1000
        resolved_ms = CPU_RESOLVED_STEPS * step_ms
        started = time.perf_counter()
        timing, attempts = _settled(frozenset(key), memory=False)
        memory, _ = _settled(frozenset(key), memory=True)
        elapsed = time.perf_counter() - started

        functions = []
        for name, res in timing.results.items():
            functions.append({
                "function_name": name,
                "fixed": name in key,
                "call_count": res.call_count,
                "total_cpu_time": round(res.total_cpu_time, 6),
                "avg_cpu_time_ms": round(res.avg_cpu_time * 1000, 3),
                "avg_wall_time_ms": round(res.total_duration / max(1, res.call_count) * 1000, 3),
                "memory_kb": round(memory.results[name].memory_peak / 1024, 1),
                "queries": timing.queries[name],
                **STEPS[name],
            })
        total = sum(f["total_cpu_time"] for f in functions) or 1e-9
        wall = sum(f["avg_wall_time_ms"] for f in functions) or 1e-9
        for f in functions:
            f["cpu_pct"] = round(f["total_cpu_time"] / total * 100, 1)
            f["wall_pct"] = round(f["avg_wall_time_ms"] / wall * 100, 1)
            # Below a few clock steps the CPU reading is rounding, not measurement,
            # so no split between computing and waiting is claimed.
            f["cpu_resolved"] = f["avg_wall_time_ms"] >= resolved_ms
            f["waiting_pct"] = (
                round(max(0.0, 1 - f["avg_cpu_time_ms"] / f["avg_wall_time_ms"]) * 100, 1)
                if f["cpu_resolved"] and f["avg_wall_time_ms"] > 0 else None
            )
        # Rank by wall time: it is what a caller waits for. CPU share is reported
        # alongside, so a function that mostly waits (N+1) stands out.
        functions.sort(key=lambda f: f["avg_wall_time_ms"], reverse=True)
        hot = functions[0]
        next_fix = next((f["function_name"] for f in functions if not f["fixed"]), None)
        result = {
            "workload": {"orders": ORDERS, "customers": CUSTOMERS, "vips": VIPS, "days": DAYS,
                         "repeat": REPEAT, "round_trip_ms": ROUND_TRIP_S * 1000},
            "fixes": list(key),
            "order": timing.order,
            "functions": functions,
            "report_cpu_ms": round(sum(f["avg_cpu_time_ms"] for f in functions), 2),
            "report_wall_ms": round(sum(f["avg_wall_time_ms"] for f in functions), 2),
            "total_cpu_time": round(total, 6),
            "hot_path": hot["function_name"],
            "hot_path_pct": hot["wall_pct"],
            "next_fix": next_fix,
            "output": timing.output,
            "cpu_clock_step_ms": round(step_ms, 6),
            # The shortest call whose CPU time is split from its waiting (cpu_resolved).
            "cpu_resolved_ms": round(resolved_ms, 6),
            "attempts": attempts,
            # Kept apart: only the timing pass's disturbance can touch CPU times.
            "disturbed": bool(timing.disturbed),
            "memory_disturbed": bool(memory.disturbed),
            "measured_in_ms": round(elapsed * 1000, 1),
            "cached": False,
            "age_s": 0.0,
        }
        _cache[key] = (time.monotonic(), result)
    return result
