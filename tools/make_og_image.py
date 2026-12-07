"""Render assets/og-image.png, the picture link previews show, from tools/og.html.

The page sets the headline over assets/hero-still.jpg, a frame of the same
ScanLine program the site's hero runs live, so the preview shows what the site
shows. It is served from a throwaway local web server and captured by a
headless Chromium browser (Edge or Chrome).

The still itself comes from the ScanLine repository:
    python -m scanline render scanline/gallery/blackhole.sl -o hero.png
        --size 1920x1080 --simd --samples 8
        --param center_x=0.7467 --param center_y=0.05 --param distance=18
        --param sky=0.063,0.082,0.184
(one command) and is saved as a JPEG, quality 84, to assets/hero-still.jpg.

Run from the repo root:
    python tools/make_og_image.py [--browser PATH]
"""

from __future__ import annotations

import argparse
import functools
import shutil
import subprocess
import tempfile
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "assets" / "og-image.png"

BROWSERS = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "google-chrome", "chromium", "microsoft-edge",
]


def find_browser(given: str | None) -> str:
    for candidate in ([given] if given else BROWSERS):
        found = shutil.which(candidate) or (candidate if Path(candidate).is_file() else None)
        if found:
            return found
    raise SystemExit("no Chromium browser found; pass --browser PATH")


class _QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        pass


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--browser", help="path to a Chromium-based browser")
    args = parser.parse_args()
    browser = find_browser(args.browser)

    handler = functools.partial(_QuietHandler, directory=str(ROOT))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}/tools/og.html"
    try:
        with tempfile.TemporaryDirectory() as profile:
            subprocess.run([
                browser, "--headless=new", "--no-first-run", "--hide-scrollbars",
                "--enable-unsafe-swiftshader", "--force-device-scale-factor=1",
                "--window-size=1200,630", "--virtual-time-budget=8000",
                f"--user-data-dir={profile}", f"--screenshot={OUT}", url,
            ], check=True, capture_output=True, timeout=120)
    finally:
        server.shutdown()
    print(f"wrote {OUT.relative_to(ROOT)} ({OUT.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main()
