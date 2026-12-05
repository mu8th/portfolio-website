"""Make assets/hero-strands.json, the runs the hero draws as strands of light.

Each strand is one simulated run of WorldLine's "raft" scenario: five Raft
nodes under crashes, partitions and message loss. What is kept of a run is its
leader timeline, which the hero turns into a strand that bends whenever the
cluster changes leader. One more strand is the first failing run of a
planted-bug scenario, drawn in red up to the moment the bug broke the cluster.

Run from the repo root, with the WorldLine checkout next to this one:
    python tools/make_hero_strands.py [--worldline ../worldline] [--count 600]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "assets" / "hero-strands.json"

#: The planted bug whose first failing run is the red strand. Its first
#: failure comes 70% of the way through its run, so the strand snaps where the
#: bundle has fanned out and the break can be seen.
BUG = "raft-vote-without-log-check"


def flatten(leaders: list[list[int]]) -> list[int]:
    """[[t_ms, leader, term], ...] -> [t_ms, leader, t_ms, leader, ...]."""
    return [value for t_ms, leader, _term in leaders for value in (t_ms, leader)]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--worldline", type=Path, default=ROOT.parent / "worldline",
                        help="path to the WorldLine checkout")
    parser.add_argument("--count", type=int, default=600, help="correct runs to draw")
    args = parser.parse_args()
    sys.path.insert(0, str(args.worldline.resolve()))

    from worldline import api

    durations = {s["name"]: s["duration_us"] // 1000 for s in api.scenarios()["scenarios"]}
    runs: list[dict] = []
    while len(runs) < args.count:
        chunk = api.explore({"scenario": "raft", "seed_start": len(runs),
                             "count": min(500, args.count - len(runs)), "stop_after": None})
        runs.extend(chunk["runs"])
    if any(not run["ok"] for run in runs):
        raise SystemExit("a run of the correct implementation failed; investigate it first")

    hunt = api.explore({"scenario": BUG, "seed_start": 0, "count": 500, "stop_after": 1})
    broken = next(run for run in hunt["runs"] if not run["ok"])
    data = {
        "scenario": "raft",
        "duration_ms": durations["raft"],
        "runs": [flatten(run["summary"]["leaders"]) for run in runs],
        "broken": {
            "scenario": BUG,
            "seed": broken["seed"],
            "title": broken["title"],
            "duration_ms": durations[BUG],
            "end_ms": broken["stats"]["virtual_us"] // 1000,
            "leaders": flatten(broken["summary"]["leaders"]),
        },
    }
    OUT.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}: {len(runs)} runs of raft, and {BUG} seed "
          f"{broken['seed']} ({broken['title']}), {OUT.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
