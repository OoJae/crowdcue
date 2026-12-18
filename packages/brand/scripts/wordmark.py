"""
Draws Crowdcue's mark and wordmark as SVG files in assets/.

The mark is a stage cue light: a hood, a bezel, and a lit core whose colour is the payment's state
(GO lime when it fired, standby violet while held, release amber when released).

The wordmark is "crowdcue" set in Fraunces at the brand's display settings (weight 780, SOFT 100),
outlined to paths, so the files need no font. Run: pnpm --filter @crowdcue/brand wordmark
"""
from pathlib import Path

from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
ASSETS.mkdir(exist_ok=True)

BLACKOUT, SPOT, GO, STANDBY, RELEASE = "#0B0A10", "#F3F1FA", "#C6FF3A", "#9B8CFF", "#FFB648"
TEXT = "crowdcue"
TRACKING = -0.012  # em


def mark_group(ink: str, core: str, glint: bool = True) -> str:
    """The cue light on a 64-unit square, centred at (32, 35)."""
    parts = [
        # The hood over the lamp.
        f'<path d="M7.6 23.6A27 27 0 0 1 56.4 23.6" fill="none" stroke="{ink}" stroke-width="6" stroke-linecap="round"/>',
        # The bezel.
        f'<circle cx="32" cy="35" r="19" fill="none" stroke="{ink}" stroke-width="5"/>',
        # The lamp, lit.
        f'<circle cx="32" cy="35" r="11.5" fill="{core}"/>',
    ]
    if glint:
        parts.append('<ellipse cx="27.6" cy="30.6" rx="3.6" ry="2.3" transform="rotate(-35 27.6 30.6)" fill="#FFFFFF" fill-opacity=".72"/>')
    return "".join(parts)


def svg(w: float, h: float, body: str, title: str) -> str:
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w:g} {h:g}" role="img" aria-label="{title}"><title>{title}</title>{body}</svg>\n'


def wordmark_paths():
    font = TTFont(ROOT / "fonts" / "fraunces-latin-soft-normal.woff2")
    font = instancer.instantiateVariableFont(font, {"wght": 780, "SOFT": 100})
    upm = font["head"].unitsPerEm
    cmap = font.getBestCmap()
    glyphs = font.getGlyphSet()
    hmtx = font["hmtx"]
    x = 0.0
    paths = []
    bounds = BoundsPen(glyphs)
    for ch in TEXT:
        name = cmap[ord(ch)]
        pen = SVGPathPen(glyphs)
        # Font units are y-up; SVG is y-down.
        glyphs[name].draw(TransformPen(pen, (1, 0, 0, -1, x, 0)))
        glyphs[name].draw(TransformPen(bounds, (1, 0, 0, 1, x, 0)))
        paths.append(pen.getCommands())
        x += hmtx[name][0] + TRACKING * upm
    xmin, ymin, xmax, ymax = bounds.bounds
    return " ".join(paths), (xmin, -ymax, xmax - xmin, ymax - ymin), upm


def main():
    d, (bx, by, bw, bh), upm = wordmark_paths()
    pad = upm * 0.02
    vb = f"{bx - pad:.0f} {by - pad:.0f} {bw + 2 * pad:.0f} {bh + 2 * pad:.0f}"
    for name, ink in (("wordmark", SPOT), ("wordmark-ink", BLACKOUT)):
        (ASSETS / f"{name}.svg").write_text(
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vb}" role="img" aria-label="Crowdcue"><title>Crowdcue</title><path fill="{ink}" d="{d}"/></svg>\n'
        )

    for name, ink, core in (
        ("mark", SPOT, GO),
        ("mark-ink", BLACKOUT, GO),
        ("mark-standby", SPOT, STANDBY),
        ("mark-release", SPOT, RELEASE),
    ):
        (ASSETS / f"{name}.svg").write_text(svg(64, 64, mark_group(ink, core), "Crowdcue"))

    # The favicon: the mark on a blackout tile, so it reads on light and dark tabs alike.
    (ASSETS / "favicon.svg").write_text(svg(64, 64, f'<rect width="64" height="64" rx="15" fill="{BLACKOUT}"/>' + mark_group(SPOT, GO), "Crowdcue"))

    # The lockup: mark, then wordmark, sharing the wordmark's x-height band.
    scale = 64 / bh * 0.74  # wordmark height ≈ mark height
    wm_w = (bw + 2 * pad) * scale
    gap = 18
    total_w = 64 + gap + wm_w
    for name, ink in (("lockup", SPOT), ("lockup-ink", BLACKOUT)):
        body = (
            f"<g>{mark_group(ink, GO)}</g>"
            f'<g transform="translate({64 + gap:.1f} {(64 - bh * scale) / 2 + 3:.1f}) scale({scale:.5f}) translate({-(bx - pad):.0f} {-by:.0f})"><path fill="{ink}" d="{d}"/></g>'
        )
        (ASSETS / f"{name}.svg").write_text(svg(round(total_w, 1), 64, body, "Crowdcue"))
    print("wrote", sorted(p.name for p in ASSETS.glob("*.svg")))


if __name__ == "__main__":
    main()
