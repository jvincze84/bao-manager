r"""Generate the PWA icons in app/static/icons/ from the SVG below.

    docker run --rm -v "$PWD:/w" -w /w python:3.13-slim \
        sh -c "pip install -q pymupdf && python scripts/make_icons.py && chown -R $(id -u):$(id -g) app/static/icons"
"""
from pathlib import Path

import pymupdf

OUT = Path(__file__).resolve().parent.parent / "app/static/icons"

BG = "#2f6feb"

# The padlock of favicon.svg in white, drawn in a 512x512 box (content kept inside the
# central 80% so the same drawing also works as a maskable icon).
CONTENT = f"""
  <path d="M184 236v-50a72 72 0 0 1 144 0v50" fill="none" stroke="#fff" stroke-width="34"/>
  <rect x="122" y="228" width="268" height="178" rx="42" fill="#fff"/>
  <circle cx="256" cy="302" r="27" fill="{BG}"/>
  <rect x="244" y="312" width="24" height="50" rx="11" fill="{BG}"/>
"""


def svg(rounded: bool, scale: float = 1.0) -> str:
    bg = f'<rect width="512" height="512" rx="112" fill="{BG}"/>' if rounded \
        else f'<rect width="512" height="512" fill="{BG}"/>'
    off = 256 * (1 - scale)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">{bg}'
            f'<g transform="translate({off} {off}) scale({scale})">{CONTENT}</g></svg>')


def render(svg_text: str, size: int, path: Path):
    doc = pymupdf.open(stream=svg_text.encode(), filetype="svg")
    pix = doc[0].get_pixmap(matrix=pymupdf.Matrix(size / 512, size / 512), alpha=True)
    pix.save(path)
    print("wrote", path, pix.width, "x", pix.height)


OUT.mkdir(parents=True, exist_ok=True)
(OUT / "icon.svg").write_text(svg(rounded=True))
render(svg(rounded=True), 192, OUT / "icon-192.png")
render(svg(rounded=True), 512, OUT / "icon-512.png")
render(svg(rounded=False, scale=0.8), 512, OUT / "icon-maskable-512.png")
# iOS rounds the corners itself and shows transparency as black.
render(svg(rounded=False), 180, OUT / "apple-touch-icon.png")
