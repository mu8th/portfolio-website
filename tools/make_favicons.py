"""Generate the portfolio favicon set (PNG + ICO) and the web manifest.

The mark is the hero's cluster in miniature: five nodes on a ring, one of them
lit as the leader, on the night background. It is drawn at eight times the
target size and scaled down, which is all the antialiasing it needs.
Run from the repo root:  python tools/make_favicons.py
"""

from __future__ import annotations

import json
import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "assets"

# The same values as the custom properties in styles.css.
NIGHT = (10, 14, 36, 255)
ICE = (199, 211, 255, 255)
TRACE = (238, 242, 255, 255)

SUPERSAMPLE = 8


def make_tile(size: int) -> Image.Image:
    """One square icon at ``size`` pixels: a rounded night tile with the ring of nodes."""
    big = size * SUPERSAMPLE
    tile = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(tile)
    draw.rounded_rectangle([0, 0, big - 1, big - 1], radius=int(big * 0.22), fill=NIGHT)

    centre, ring = big / 2, big * 0.3
    nodes = [
        (centre + ring * math.cos(math.pi / 2 - i * 2 * math.pi / 5),
         centre - ring * math.sin(math.pi / 2 - i * 2 * math.pi / 5))
        for i in range(5)
    ]
    leader = 1  # n2, as in the hero's first term
    # Small icons get thicker strokes so the ring survives the downscale.
    line = max(1, round(big * (0.045 if size <= 32 else 0.02)))
    for i, (x, y) in enumerate(nodes):
        if i != leader:
            draw.line([nodes[leader], (x, y)], fill=ICE[:3] + (110,), width=line)

    glow = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    lx, ly = nodes[leader]
    halo = big * 0.17
    halo_box = [lx - halo, ly - halo, lx + halo, ly + halo]
    ImageDraw.Draw(glow).ellipse(halo_box, fill=TRACE[:3] + (150,))
    tile.alpha_composite(glow.filter(ImageFilter.GaussianBlur(big * 0.05)))

    dot = big * (0.095 if size <= 32 else 0.075)
    for i, (x, y) in enumerate(nodes):
        colour = TRACE if i == leader else ICE
        r = dot * (1.25 if i == leader else 1.0)
        draw = ImageDraw.Draw(tile)
        draw.ellipse([x - r, y - r, x + r, y + r], fill=colour)

    # Clip the glow back to the rounded tile.
    mask = Image.new("L", (big, big), 0)
    corner = int(big * 0.22)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, big - 1, big - 1], radius=corner, fill=255)
    clipped = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    clipped.paste(tile, (0, 0), mask)
    return clipped.resize((size, size), Image.LANCZOS)


def main() -> None:
    sizes = {
        "favicon-16x16.png": 16,
        "favicon-32x32.png": 32,
        "favicon-192x192.png": 192,
        "favicon-512x512.png": 512,
        "apple-touch-icon.png": 180,
    }
    for name, size in sizes.items():
        make_tile(size).save(ASSETS / name)
        print(f"wrote {name} ({size}px)")

    make_tile(48).save(ASSETS / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)])
    print("wrote favicon.ico (16/32/48)")

    # Icon paths are relative to the manifest, which lives in assets/ too.
    manifest = {
        "name": "Muath Alsawaier | Backend systems and developer tooling",
        "short_name": "Muath",
        "description": "Nine backend and developer-tooling projects, each with a live demo.",
        "start_url": "/",
        "display": "standalone",
        "background_color": "#0a0e24",
        "theme_color": "#0a0e24",
        "icons": [
            {"src": "favicon-192x192.png", "sizes": "192x192", "type": "image/png"},
            {"src": "favicon-512x512.png", "sizes": "512x512", "type": "image/png"},
        ],
    }
    text = json.dumps(manifest, indent=2) + "\n"
    (ASSETS / "site.webmanifest").write_text(text, encoding="utf-8", newline="\n")
    print("wrote site.webmanifest")


if __name__ == "__main__":
    main()
