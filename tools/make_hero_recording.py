"""Record the hero's cluster for the times the demo server cannot be reached.

The hero normally plays a live simulation computed by the server. If the
server does not answer, it plays ``assets/worldline-hero.json`` instead and
says that it is a recording. This script makes that recording with the same
code the server runs: WorldLine's "raft-live" scenario, through its JSON API,
with a few faults injected at fixed times so the recording shows elections,
a partition and recovery.

Run from the repo root, with the WorldLine checkout next to this one:
    python tools/make_hero_recording.py [--worldline ../worldline]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "assets" / "worldline-hero.json"

SEED = 7
LENGTH_US = 24_000_000
#: What happens in the recording, as WorldLine fault JSON: [at_us, kind, *args].
FAULTS = [
    [5_200_000, "crash", "leader", 2_400_000],
    [11_000_000, "isolate", "leader", 3_000_000],
    [17_500_000, "loss", 300_000, 2_500_000],
]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--worldline", type=Path, default=ROOT.parent / "worldline",
                        help="path to the WorldLine checkout")
    args = parser.parse_args()
    sys.path.insert(0, str(args.worldline.resolve()))

    from worldline import api, scenario

    plan = scenario.get("raft-live").plan(SEED).to_json()
    plan["faults"] = FAULTS
    run = api.run({"scenario": "raft-live", "seed": SEED, "plan": plan, "until_us": LENGTH_US})
    if run["violation"] is not None:
        raise SystemExit(f"the recorded run broke a check: {run['violation']['title']}")
    OUT.write_text(json.dumps(run, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}: {run['end_us'] / 1e6:g} virtual seconds, "
          f"{len(run['messages'])} messages, {OUT.stat().st_size // 1024} KB, "
          f"fingerprint {run['fingerprint'][:16]}")


if __name__ == "__main__":
    main()
