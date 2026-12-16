"""README art for AgenTest, in the brand's world: security paper, banknote ink, guilloche, typed fields.

GitHub renders SVG in an <img> sandbox without web fonts, so every letter is outlined from the brand
fonts (Noticia Text Bold, Libre Caslon Text, Courier Prime). Writes light and dark variants.

Usage: python .github/assets/readme-art.py <fonts-dir> .github/assets
The fonts are the OFL files from github.com/google/fonts: NoticiaText-Bold.ttf, LibreCaslonText[wght].ttf,
LibreCaslonText-Italic[wght].ttf, CourierPrime-Regular.ttf and CourierPrime-Bold.ttf. Needs fontTools.
"""
import math
import sys
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

FONTS, OUT = Path(sys.argv[1]), Path(sys.argv[2])
OUT.mkdir(parents=True, exist_ok=True)

THEMES = {
    "light": dict(paper="#dee5d6", shade="#d5dfcf", ink="#184633", deep="#0d3b2a", muted="#45604f",
                  owed="#67163c", guilloche=0.10, field="#cfdac8"),
    "dark": dict(paper="#10241b", shade="#142c21", ink="#a9c2b2", deep="#dee5d6", muted="#8aa596",
                 owed="#e39ab8", guilloche=0.13, field="#183426"),
}


class Face:
    def __init__(self, file):
        self.font = TTFont(FONTS / file)
        self.upm = self.font["head"].unitsPerEm
        self.cmap = self.font.getBestCmap()
        self.glyphs = self.font.getGlyphSet()
        self.hmtx = self.font["hmtx"]

    def width(self, text, size, tracking=0.0):
        s = size / self.upm
        return sum(self.hmtx[self.cmap[ord(c)]][0] * s + tracking * size for c in text) - tracking * size

    def path(self, text, x, baseline, size, tracking=0.0):
        """One SVG path for a line of text, outlined, with its left edge at x."""
        s = size / self.upm
        pen = SVGPathPen(self.glyphs, ntos=lambda v: f"{v:.1f}".rstrip("0").rstrip("."))
        for c in text:
            name = self.cmap[ord(c)]
            self.glyphs[name].draw(TransformPen(pen, (s, 0, 0, -s, x, baseline)))
            x += self.hmtx[name][0] * s + tracking * size
        return pen.getCommands()


noticia = Face("NoticiaText-Bold.ttf")
caslon = Face("LibreCaslonText[wght].ttf")
caslon_italic = Face("LibreCaslonText-Italic[wght].ttf")
typed = Face("CourierPrime-Regular.ttf")
typed_bold = Face("CourierPrime-Bold.ttf")

MARK = ('<path d="M20 3 3 19.5l5.5 5.2L20 13.6l11.5 11.1 5.5-5.2Z"/>'
        '<path d="M17.6 20.6 3 34.6l5.5 3.4 9.1-8.7Zm4.8 0v9.3l9.1 8.7 5.5-3.4Z"/>')


def guilloche(w, h, cx, cy, color, opacity):
    """Engraved security-paper rosettes: two families of phase-shifted hypotrochoid-like waves."""
    lines = []
    for k in range(28):
        phase = k * math.pi / 14
        pts = []
        for i in range(0, 361, 3):
            t = math.radians(i)
            r = 120 + 42 * math.sin(6 * t + phase) + 18 * math.sin(11 * t - phase)
            pts.append((cx + 2.6 * r * math.cos(t), cy + 1.05 * r * math.sin(t)))
        d = "M" + " L".join(f"{x:.1f} {y:.1f}" for x, y in pts) + "Z"
        lines.append(d)
    waves = []
    for k in range(16):
        phase = k * math.pi / 8
        pts = [(x, h * 0.5 + (h * 0.36) * math.sin(x / 61 + phase) * math.cos(x / 233 - phase / 2))
               for x in range(-10, w + 11, 6)]
        waves.append("M" + " L".join(f"{x:.1f} {y:.1f}" for x, y in pts))
    return (f'<g fill="none" stroke="{color}" stroke-width="0.7" opacity="{opacity}">'
            + "".join(f'<path d="{d}"/>' for d in waves) + "</g>"
            + f'<g fill="none" stroke="{color}" stroke-width="0.8" opacity="{opacity * 1.3:.3f}">'
            + "".join(f'<path d="{d}"/>' for d in lines) + "</g>")


def scooped_rule(x, y, w, h, r, color, width):
    """A rectangle whose corners are scooped inward, like the certificate's inner rule."""
    return (f'<path fill="none" stroke="{color}" stroke-width="{width}" stroke-linejoin="round" d="'
            f"M{x + r} {y}H{x + w - r}A{r} {r} 0 0 0 {x + w} {y + r}V{y + h - r}"
            f"A{r} {r} 0 0 0 {x + w - r} {y + h}H{x + r}A{r} {r} 0 0 0 {x} {y + h - r}"
            f'V{y + r}A{r} {r} 0 0 0 {x + r} {y}Z"/>')


def banner(theme):
    t = THEMES[theme]
    W, H = 1280, 420
    title_size, tag_size = 104, 33
    mark_size = title_size * 1.02
    gap = 30
    title_w = noticia.width("AgenTest", title_size, -0.025)
    total = mark_size + gap + title_w
    left = (W - total) / 2
    title_base = 205
    tagline = "Tests that prove bytes, not commits."
    tag_w = caslon_italic.width(tagline, tag_size)
    strap = "AGT CHECK  ·  A VITEST FORK  ·  MIT"
    strap_size = 17
    strap_w = typed_bold.width(strap, strap_size, 0.14)
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" '
        f'role="img" aria-label="AgenTest: tests that prove bytes, not commits.">',
        f'<rect width="{W}" height="{H}" rx="18" fill="{t["paper"]}"/>',
        guilloche(W, H, W / 2, H / 2, t["ink"], t["guilloche"]),
        f'<rect x="14" y="14" width="{W - 28}" height="{H - 28}" rx="10" fill="none" stroke="{t["ink"]}" '
        f'stroke-width="1.5" opacity="0.55"/>',
        scooped_rule(34, 34, W - 68, H - 68, 18, t["deep"], 2.2),
        # the mark, its cap aligned with the title
        f'<g fill="{t["deep"]}" transform="translate({left:.1f} {title_base - mark_size * 0.86:.1f}) '
        f'scale({mark_size / 40:.4f})">{MARK}</g>',
        f'<path fill="{t["deep"]}" d="{noticia.path("AgenTest", left + mark_size + gap, title_base, title_size, -0.025)}"/>',
        # a short double rule under the title, like an engraved underline
        f'<g stroke="{t["ink"]}" stroke-width="1.4"><path d="M{W / 2 - 150} 242H{W / 2 + 150}"/>'
        f'<path d="M{W / 2 - 110} 248H{W / 2 + 110}" opacity="0.6"/></g>',
        f'<path fill="{t["ink"]}" d="{caslon_italic.path(tagline, (W - tag_w) / 2, 300, tag_size)}"/>',
        f'<path fill="{t["muted"]}" d="{typed_bold.path(strap, (W - strap_w) / 2, 346, strap_size, 0.14)}"/>',
        "</svg>",
    ]
    return "\n".join(parts)


TERMINAL = [
    ("prompt", "$ npx agt check"),
    ("failing", "FAILING st_3f1c9a: 2 ran, 896 still proven, 898 total, 4.1s"),
    ("blank", ""),
    ("fail", "FAIL src/cart/discount.ts:18"),
    ("plain", "  discount > caps at 50%"),
    ("plain", "  expected 60 to be 50"),
    ("suspect", "  suspect: src/cart/discount.ts: applyDiscount changed"),
]


def terminal(theme):
    t = THEMES[theme]
    W, size, lead, pad_top = 1280, 25, 41, 104
    H = pad_top + lead * (len(TERMINAL) - 1) + 62
    out = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" '
        f'role="img" aria-label="agt check output: FAILING, 2 ran, 896 still proven of 898; the failure names '
        f'its suspect, applyDiscount changed.">',
        f'<rect width="{W}" height="{H}" rx="18" fill="{t["shade"]}"/>',
        f'<rect x="1" y="1" width="{W - 2}" height="{H - 2}" rx="17" fill="none" stroke="{t["ink"]}" '
        f'stroke-width="1.5" opacity="0.5"/>',
        # a typed-form header strip
        f'<path d="M1 62H{W - 1}" stroke="{t["ink"]}" stroke-width="1.2" opacity="0.45"/>',
        f'<g fill="{t["muted"]}">'
        + "".join(f'<circle cx="{40 + i * 26}" cy="31" r="7" opacity="{0.55 - i * 0.12:.2f}"/>' for i in range(3))
        + "</g>",
        f'<path fill="{t["muted"]}" d="{typed_bold.path("AGT  ·  TERMINAL", W - 40 - typed_bold.width("AGT  ·  TERMINAL", 15, 0.14), 37, 15, 0.14)}"/>',
    ]
    y = pad_top
    x = 52
    for kind, text in TERMINAL:
        if kind == "blank":
            y += lead
            continue
        if kind == "prompt":
            out.append(f'<path fill="{t["muted"]}" d="{typed.path("$", x, y, size)}"/>')
            rest = text[1:]
            out.append(f'<path fill="{t["deep"]}" d="{typed_bold.path(rest, x + typed.width("$", size), y, size)}"/>')
        elif kind == "failing":
            word = "FAILING"
            # a stamped verdict: maroon, boxed like the rubber stamp on the certificate
            ww = typed_bold.width(word, size)
            out.append(f'<rect x="{x - 8}" y="{y - size * 0.86:.1f}" width="{ww + 16:.1f}" height="{size * 1.2:.1f}" '
                       f'rx="4" fill="none" stroke="{t["owed"]}" stroke-width="1.8"/>')
            out.append(f'<path fill="{t["owed"]}" d="{typed_bold.path(word, x, y, size)}"/>')
            out.append(f'<path fill="{t["deep"]}" d="{typed.path(text[len(word):], x + ww + 14, y, size)}"/>')
        elif kind == "fail":
            out.append(f'<path fill="{t["owed"]}" d="{typed_bold.path("FAIL", x, y, size)}"/>')
            out.append(f'<path fill="{t["deep"]}" d="{typed.path(text[4:], x + typed_bold.width("FAIL", size), y, size)}"/>')
        elif kind == "suspect":
            lead_text = "  suspect:"
            out.append(f'<path fill="{t["deep"]}" d="{typed_bold.path(lead_text, x, y, size)}"/>')
            rest = text[len(lead_text):]
            rx = x + typed_bold.width(lead_text, size)
            out.append(f'<rect x="{rx + 6:.1f}" y="{y - size * 0.86:.1f}" width="{typed.width(rest, size) - 2:.1f}" '
                       f'height="{size * 1.2:.1f}" rx="3" fill="{t["field"]}"/>')
            out.append(f'<path fill="{t["deep"]}" d="{typed.path(rest, rx, y, size)}"/>')
        else:
            out.append(f'<path fill="{t["ink"]}" d="{typed.path(text, x, y, size)}"/>')
        y += lead
    out.append("</svg>")
    return "\n".join(out)


def stats(theme):
    """The two measured results as engraved bar pairs: without agt's reuse, and with it."""
    t = THEMES[theme]
    W, H = 1280, 330
    out = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" role="img" '
        f'aria-label="Measured: six merges on a 900-file suite reran 219 test files instead of 1,600; a pull '
        f'request with shared proofs took 13.2 s instead of 38 to 43 s.">',
        f'<rect width="{W}" height="{H}" rx="18" fill="{t["paper"]}"/>',
        f'<rect x="1" y="1" width="{W - 2}" height="{H - 2}" rx="17" fill="none" stroke="{t["ink"]}" '
        f'stroke-width="1.5" opacity="0.5"/>',
    ]
    rows = [
        ("SIX MERGES, ~900-FILE SUITE", "test files rerun", 1600, "1,600", 219, "219", None),
        ("PULL REQUEST WITH SHARED PROOFS", "seconds", 43, "38\u201343 s", 13.2, "13.2 s", 38),
    ]
    x0, bar_w, y = 300, 800, 70
    for label, unit, full, full_text, used, used_text, full_low in rows:
        out.append(f'<path fill="{t["muted"]}" d="{typed_bold.path(label, 52, y, 15, 0.14)}"/>')
        scale = bar_w / full
        # without: hatched, like an engraved fill
        by = y + 22
        hatch = f"h{theme}{int(full)}"
        out.append(f'<defs><pattern id="{hatch}" width="7" height="7" patternUnits="userSpaceOnUse" '
                   f'patternTransform="rotate(45)"><path d="M0 0V7" stroke="{t["ink"]}" stroke-width="1.6" '
                   f'opacity="0.55"/></pattern></defs>')
        out.append(f'<path fill="{t["muted"]}" d="{typed.path("without", 52, by + 19, 19)}"/>')
        out.append(f'<rect x="{x0}" y="{by}" width="{bar_w}" height="26" fill="url(#{hatch})" '
                   f'stroke="{t["ink"]}" stroke-width="1.2"/>')
        if full_low:
            out.append(f'<path d="M{x0 + full_low * scale:.1f} {by - 4}V{by + 30}" stroke="{t["ink"]}" '
                       f'stroke-width="1.2" stroke-dasharray="3 3"/>')
        out.append(f'<path fill="{t["deep"]}" d="{typed_bold.path(full_text, x0 + bar_w + 18, by + 19, 20)}"/>')
        # with agt: solid ink
        wy = by + 40
        out.append(f'<path fill="{t["deep"]}" d="{typed_bold.path("with agt", 52, wy + 19, 19)}"/>')
        out.append(f'<rect x="{x0}" y="{wy}" width="{used * scale:.1f}" height="26" fill="{t["deep"]}"/>')
        out.append(f'<path fill="{t["deep"]}" d="{typed_bold.path(used_text, x0 + used * scale + 18, wy + 19, 20)}"/>')
        unit_w = typed.width(unit, 15)
        out.append(f'<path fill="{t["muted"]}" d="{typed.path(unit, W - 52 - unit_w, y, 15)}"/>')
        y += 140
    out.append("</svg>")
    return "\n".join(out)

for theme in THEMES:
    (OUT / f"banner-{theme}.svg").write_text(banner(theme), encoding="utf-8")
    (OUT / f"terminal-{theme}.svg").write_text(terminal(theme), encoding="utf-8")
    (OUT / f"measured-{theme}.svg").write_text(stats(theme), encoding="utf-8")
for f in sorted(OUT.iterdir()):
    print(f"{f.name:22} {f.stat().st_size // 1024} KB")
