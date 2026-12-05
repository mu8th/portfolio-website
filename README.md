# muath.online

The portfolio of Muath Alsawaier: nine projects, each with a demo that runs the
project's own code. Every result on the page is computed for the page view
that shows it; when the demo server cannot be reached, the page says so instead
of showing a stored result as a live one.

The page opens on 601 strands of light. Each is one simulated run of a
five-node Raft cluster under crashes and partitions, computed by
[WorldLine](https://github.com/mu8th/worldline), and it bends wherever that
run's cluster changed leader. One strand is red: a run with a planted bug,
which snaps where the bug broke the cluster. The WorldLine section further down
hunts for that bug live, shrinks the failing run and replays it.

## How it is built

The site is one HTML page, one stylesheet and plain JavaScript, with no
framework and no build step. `backend/` is a FastAPI application that serves the
page and the demo API on one origin; in production Caddy sits in front of it.

```
index.html, styles.css, script.js   the page, the design system, shared helpers
assets/gl-stage.js                  a small WebGL2 renderer for glowing line work
assets/prism.js                     a WorldLine trace drawn as a space-time diagram (the replay)
assets/hero-art.js                  the hero's strands of light, one per simulated run, drawn on the GPU
assets/hero.js                      the hero: its data, layout, pointer and motion
assets/demo-*.js, demo-*.css        one file pair per demo
backend/main.py                     routes; each demo's logic is in backend/services/
deploy/oracle/                      the server bootstrap, run on every push to main
tools/                              favicons, the hero's runs (make_hero_strands.py), the link preview image
```

The demos reuse the projects themselves, not copies: the backend imports the
sibling repositories (WorldLine, FaultLine, the contract tester, the scanner,
the profiler) from checkouts next to this one, and proxies the CodeRAG demo to
that project's own server. `backend/README.md` lists every endpoint and the code
behind it.

### Design

One dark ground at three depths: the page, each demo set into it a step
darker, and the wells where data is drawn darker still. Hue is reserved: amber
is a fault that was injected or a limit, red is something that broke, green is
something that held. Normal operation is drawn in light alone. Type is Archivo,
whose width axis carries the headings, with Martian Mono for code only.

## Running it locally

All seven repositories go side by side in one folder:

```
projects/
  portfolio-website/   this repository
  worldline/  faultline/  api-contract-tester/  code-rag/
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
`deploy/oracle/setup.sh` on the server: it syncs all seven repositories,
refreshes the virtual environments, restarts the services and smoke-tests every
demo over HTTPS. See `deploy/oracle/README.md`.
