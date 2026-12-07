# muath.online

The portfolio of Muath Alsawaier: ten projects, each with a demo that runs the
project's own code. Every result on the page is computed for the page view
that shows it; when the demo server cannot be reached, the page says so instead
of showing a stored result as a live one.

The page opens on a black hole, and the picture is not an image. It is a
program in the [ScanLine](https://github.com/mu8th/scanline) language, compiled
on the server to WebAssembly by the ScanLine compiler and run in the visitor's
browser on every core, four pixels per instruction. Each pixel follows one ray
of light as the hole's gravity bends it. The frame draws itself once, row by
row under a line of light, and the caption reports how long that took on the
machine in front of it. The ScanLine section further down has the editor, the
four measured builds, and the check that all of them drew the same bytes.

The WorldLine section opens on 601 strands of light. Each is one simulated run
of a five-node Raft cluster under crashes and partitions, computed by
[WorldLine](https://github.com/mu8th/worldline), and it bends wherever that
run's cluster changed leader. One strand is red: a run with a planted bug,
which snaps where the bug broke the cluster. The demo under it hunts for a
planted bug live and shows the failing run, cut down to what causes it.

## How it is built

The site is one HTML page, one stylesheet and plain JavaScript, with no
framework and no build step. `backend/` is a FastAPI application that serves the
page and the demo API on one origin; in production Caddy sits in front of it.

```
index.html, styles.css, script.js   the page, the design system, shared helpers
assets/scanline-runtime.js          runs compiled ScanLine programs: a worker pool, stills, play, timing
assets/scanline-worker.js           one worker: a WebAssembly instance drawing bands of a frame
assets/hero.js                      the hero: the black hole, its first sweep, dragging the sky
assets/hero-still.jpg               the same program rendered ahead of time, shown until the live frame
assets/gl-stage.js                  a small WebGL2 renderer for glowing line work
assets/hero-art.js                  strands of light, one per simulated run, drawn on the GPU
assets/worldline-strands.js         the strands as the figure that opens the WorldLine section
assets/demo-*.js, demo-*.css        one file pair per demo
backend/main.py                     routes; each demo's logic is in backend/services/
deploy/oracle/                      the server bootstrap, run on every push to main
tools/                              favicons, the strands' runs (make_hero_strands.py), the link preview image
```

The demos reuse the projects themselves, not copies: the backend imports the
sibling repositories (ScanLine, WorldLine, FaultLine, the contract tester, the
scanner, the profiler) from checkouts next to this one, and proxies the CodeRAG
demo to that project's own server. ScanLine and WorldLine are CPU-bound pure
Python, so each runs in a worker process of its own (`backend/services/engine.py`). `backend/README.md` lists every endpoint and the code
behind it.

### Design

Lines of light on a deep field. One dark ground at three depths: the page,
each demo set into it a step darker, and the wells where data is drawn darker
still. Light is drawn thin: display type is light and wide (Archivo's width
axis carries the headings; Martian Mono is for code only), rules are hairlines,
and the one thing that moves on its own is the line that draws the hero, once.
Black is reserved for the event horizon. Hue is reserved too: amber is a fault
that was injected or a limit, red is something that broke, green is something
that held. Normal operation is drawn in light alone.

## Running it locally

All eight repositories go side by side in one folder:

```
projects/
  portfolio-website/   this repository
  scanline/  worldline/  faultline/  api-contract-tester/  code-rag/
  performance-profiler/  vulnerability-scanner/
```

(The last two are cloned from `mu8th/perf-profiler` and `mu8th/vuln-scanner`.)
Then, from this repository:

```
pip install -r requirements.txt
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8085
```

and open http://127.0.0.1:8085/. The CodeRAG demo also needs that project's
demo server on port 8090 (see `deploy/oracle/setup.sh` for the exact command).
A demo whose backend is missing says so and shows nothing as a result.

Tests: `python -m pytest backend/tests -q`, with `PORTFOLIO_SERVER_DIR` pointing
at the folder that holds the sibling repositories.

## Deployment

Pushing to `main` runs `.github/workflows/deploy.yml`, which runs
`deploy/oracle/setup.sh` on the server: it fetches all eight repositories and
only then moves any of them forward, refreshes the virtual environments,
restarts the services and smoke-tests every demo over HTTPS. If a repository
cannot be reached, it stops before changing anything, so the running site is
never left half-updated. See `deploy/oracle/README.md`.
