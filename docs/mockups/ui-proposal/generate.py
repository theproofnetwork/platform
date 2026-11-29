"""Generate SVG UI mockups for the qedmarket issue from the hand-drawn sketch."""
import datetime
import math
import os
import sys
from html import escape

OUT = sys.argv[1]
os.makedirs(OUT, exist_ok=True)

BG = '#fefefd'
INK = '#1d1d1d'
MUTED = '#777'
SUBTLE = '#555'
FAINT = '#aaa'
RULE = '#ddd'
RULE_SOFT = '#eee'
CARD = '#fff'
HL = '#f3f3f1'
ACCENT = '#1f4e8c'
UP = '#1a7f37'
DOWN = '#b31b1b'
NOTE = '#c4620f'
SERIES = [ACCENT, '#2f9e8f', '#8a4fbf', '#d08a1e']

SERIF = "Georgia, 'Times New Roman', serif"
MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
SANS = "-apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"


def T(x, y, s, size=14, fill=INK, font=SERIF, anchor='start', weight=None, raw=False, extra=''):
    w = f' font-weight="{weight}"' if weight else ''
    body = s if raw else escape(s)
    return (f'<text x="{x:.1f}" y="{y:.1f}" font-family="{font}" font-size="{size}" fill="{fill}" '
            f'text-anchor="{anchor}"{w} {extra}>{body}</text>')


def R(x, y, w, h, rx=0, fill='none', stroke=None, sw=1, extra=''):
    s = f' stroke="{stroke}" stroke-width="{sw}"' if stroke else ''
    return f'<rect x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="{rx}" fill="{fill}"{s} {extra}/>'


def L(x1, y1, x2, y2, stroke=RULE, sw=1, extra=''):
    return f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" stroke="{stroke}" stroke-width="{sw}" {extra}/>'


def P(d, stroke=INK, sw=1.5, fill='none', extra=''):
    return f'<path d="{d}" stroke="{stroke}" stroke-width="{sw}" fill="{fill}" stroke-linejoin="round" stroke-linecap="round" {extra}/>'


def C(cx, cy, r, fill=INK, stroke=None, sw=1.5):
    s = f' stroke="{stroke}" stroke-width="{sw}"' if stroke else ''
    return f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r}" fill="{fill}"{s}/>'


def poly(pts):
    return 'M' + ' L'.join(f'{x:.1f},{y:.1f}' for x, y in pts)


def smooth(pts):
    """Catmull-Rom through the points, as cubic Béziers."""
    d = f'M{pts[0][0]:.1f},{pts[0][1]:.1f}'
    for i in range(len(pts) - 1):
        p0 = pts[i - 1] if i else pts[i]
        p1, p2 = pts[i], pts[i + 1]
        p3 = pts[i + 2] if i + 2 < len(pts) else p2
        c1 = (p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6)
        c2 = (p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6)
        d += f' C{c1[0]:.1f},{c1[1]:.1f} {c2[0]:.1f},{c2[1]:.1f} {p2[0]:.1f},{p2[1]:.1f}'
    return d


def check(cx, cy, r=6.5, color=ACCENT):
    """The 'official verifier' marker: a circled tick."""
    return (C(cx, cy, r, fill='none', stroke=color, sw=1.3) +
            P(f'M{cx - r * .45:.1f},{cy + r * .02:.1f} L{cx - r * .1:.1f},{cy + r * .38:.1f} L{cx + r * .48:.1f},{cy - r * .35:.1f}',
              stroke=color, sw=1.4))


def note(tx, ty, text, ax, ay, anchor='start', size=12, bend=0.15):
    """An annotation: orange text at (tx,ty) with an arrow to (ax,ay). Text may hold '\n'."""
    out = []
    for i, line in enumerate(text.split('\n')):
        out.append(T(tx, ty + i * (size + 3), line, size=size, fill=NOTE, font=SANS, anchor=anchor, extra='font-style="italic"'))
    if ax is not None:
        out.append(arrow_from_text(tx, ty, text, ax, ay, anchor, size, bend))
    return ''.join(out)


def arrow_from_text(tx, ty, text, ax, ay, anchor, size, bend=0.15):
    lines = text.split('\n')
    width = max(len(l) for l in lines) * size * 0.5
    height = len(lines) * (size + 3)
    left = tx - (width if anchor == 'end' else width / 2 if anchor == 'middle' else 0)
    # Start from the text box edge closest to the target.
    cx = min(max(ax, left), left + width)
    top, bottom = ty - size, ty - size + height
    if ay < top:
        sx, sy = cx, top - 3
    elif ay > bottom:
        sx, sy = cx, bottom + 1
    else:
        sx, sy = (left - 4 if ax < left else left + width + 4), ty - size / 3
    mx, my = (sx + ax) / 2, (sy + ay) / 2
    qx, qy = mx - (ay - sy) * bend, my + (ax - sx) * bend
    # Stop short of the target, so the arrowhead points at the element without touching it.
    dx, dy = ax - qx, ay - qy
    dl = math.hypot(dx, dy) or 1
    ax, ay = ax - dx / dl * 4, ay - dy / dl * 4
    return P(f'M{sx:.1f},{sy:.1f} Q{qx:.1f},{qy:.1f} {ax:.1f},{ay:.1f}', stroke=NOTE, sw=1.1,
             extra='marker-end="url(#ah)"')


DEFS = (f'<marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
        f'<path d="M0,1 L9,5 L0,9" fill="none" stroke="{NOTE}" stroke-width="1.6"/></marker>'
        f'<filter id="sh" x="-5%" y="-5%" width="110%" height="120%"><feDropShadow dx="0" dy="1" stdDeviation="1.2" flood-opacity=".08"/></filter>')


def svg(w, h, body, title):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}" role="img">'
            f'<title>{escape(title)}</title><defs>{DEFS}</defs>{R(0, 0, w, h, fill=BG)}{body}</svg>\n')


def heading(x, y, s, sub=None):
    out = T(x, y, s, size=20, fill=INK)
    if sub:
        out += T(x, y + 20, sub, size=13, fill=MUTED, extra='font-style="italic"')
    return out


def label(x, y, s):
    return T(x, y, s.upper(), size=10.5, fill=FAINT, font=SANS, extra='letter-spacing="1.2"')


# ---------------------------------------------------------------- data

def walk(n, seed, start, end, vol=0.09):
    """A deterministic, wiggly price path from start to end, kept inside (0.02, 0.98)."""
    vals = []
    for i in range(n):
        t = i / (n - 1)
        base = start + (end - start) * t
        wig = (math.sin(i * 0.9 + seed) * 0.6 + math.sin(i * 2.3 + seed * 1.7) * 0.4) * vol * math.sin(math.pi * t) ** 0.4
        vals.append(min(0.98, max(0.02, base + wig)))
    vals[-1] = end
    return vals


def to_pts(vals, x, y, w, h):
    n = len(vals)
    return [(x + w * i / (n - 1), y + h * (1 - v)) for i, v in enumerate(vals)]


SPARK = [0.42, 0.46, 0.38, 0.44, 0.36, 0.40, 0.55, 0.50, 0.47, 0.58, 0.62, 0.57, 0.64, 0.60, 0.53, 0.44, 0.41, 0.49,
         0.43, 0.39, 0.46, 0.52, 0.48, 0.56, 0.61, 0.66, 0.59, 0.68, 0.72, 0.70]


def spark(x, y, w, h, vals, uid, two_colour=True, axis=True, sw=1.6):
    """Price history: area-less line, 50% guide, optionally coloured by side of 50%."""
    pts = to_pts(vals, x, y, w, h)
    mid = y + h / 2
    out = [L(x, y, x + w, y, RULE_SOFT), L(x, y + h, x + w, y + h, RULE_SOFT),
           L(x, mid, x + w, mid, RULE, extra='stroke-dasharray="3 3"')]
    d = poly(pts)
    if two_colour:
        out.append(f'<clipPath id="a{uid}"><rect x="{x - 2}" y="{y - 4}" width="{w + 4}" height="{h / 2 + 4}"/></clipPath>'
                   f'<clipPath id="b{uid}"><rect x="{x - 2}" y="{mid}" width="{w + 4}" height="{h / 2 + 4}"/></clipPath>')
        out.append(P(d, stroke=UP, sw=sw, extra=f'clip-path="url(#a{uid})"'))
        out.append(P(d, stroke=DOWN, sw=sw, extra=f'clip-path="url(#b{uid})"'))
    else:
        out.append(f'<path d="{d} L{x + w:.1f},{y + h:.1f} L{x:.1f},{y + h:.1f} Z" fill="{ACCENT}" fill-opacity=".06"/>')
        out.append(P(d, stroke=ACCENT, sw=sw))
    out.append(C(*pts[-1], 2.6, fill=UP if (two_colour and vals[-1] >= .5) else ACCENT))
    if axis:
        out.append(T(x, y + h + 12, '10.10.26', size=9, fill=FAINT, font=MONO))
        out.append(T(x + w, y + h + 12, 'today', size=9, fill=FAINT, font=MONO, anchor='end'))
    return ''.join(out)


def change(up, s):
    col = UP if up else DOWN
    tri = '▲' if up else '▼'
    return f'<tspan fill="{col}" font-size="10">{tri}</tspan> {escape(s)}'


# ---------------------------------------------------------------- cards

def card_frame(x, y, w, h):
    return R(x, y, w, h, rx=6, fill=CARD, stroke=RULE, extra='filter="url(#sh)"')


def verifier(x_right, y):
    """'Lean 4 ⓥ' right-aligned so the tick ends at x_right."""
    return T(x_right - 18, y, 'Lean 4', size=13, fill=SUBTLE, anchor='end') + check(x_right - 7, y - 4.5)


def card_thin(x, y, kind='market'):
    w, h = 410, 64
    o = [card_frame(x, y, w, h)]
    o.append(T(x + 16, y + 26, 'Riemann Hypothesis for Dirichlet L-…', size=16))
    if kind == 'market':
        o.append(T(x + w - 16, y + 26, '2,900 \\$', size=12.5, fill=MUTED, font=MONO, anchor='end'))
        o.append(T(x + 16, y + 48, 'due 25.11.27', size=13, fill=SUBTLE))
        o.append(T(x + w - 16, y + 49, change(True, '70%'), size=15, font=MONO, anchor='end', raw=True))
    else:
        o.append(T(x + w - 16, y + 26, '4,630 \\$', size=12.5, fill=MUTED, font=MONO, anchor='end'))
        o.append(T(x + 16, y + 48, E_LABEL, size=13, fill=SUBTLE))
        o.append(T(x + w - 16, y + 49, change(True, '5d'), size=15, font=MONO, anchor='end', raw=True))
    o.append(verifier(x + 262, y + 48))
    return ''.join(o), (w, h)


def card_narrow(x, y, kind='market'):
    if kind == 'next':
        return card_narrow_next(x, y)
    w, h = 280, 98
    o = [card_frame(x, y, w, h)]
    o.append(T(x + 16, y + 28, 'Riemann Hypothesis for Diri…', size=16))
    o.append(T(x + 16, y + 54, 'due 25.11.27' if kind == 'market' else E_LABEL, size=13, fill=SUBTLE))
    o.append(verifier(x + w - 16, y + 54))
    if kind == 'market':
        o.append(T(x + 16, y + 81, '2,900 \\$', size=12.5, fill=MUTED, font=MONO))
        o.append(T(x + w - 16, y + 81, change(False, '70%'), size=15, font=MONO, anchor='end', raw=True))
    else:
        o.append(T(x + 16, y + 81, '4,630 \\$', size=12.5, fill=MUTED, font=MONO))
        o.append(T(x + w - 16, y + 81, change(True, '5d'), size=15, font=MONO, anchor='end', raw=True))
    return ''.join(o), (w, h)


def card_narrow_next(x, y):
    w, h = 280, 98
    o = [card_frame(x, y, w, h)]
    o.append(T(x + 16, y + 28, 'Riemann Hypothesis for Diri…', size=16))
    o.append(T(x + 16, y + 54, 'next 25.11.27', size=13, fill=SUBTLE))
    o.append(verifier(x + w - 16, y + 54))
    o.append(T(x + 16, y + 81, '4,630 \\$', size=12.5, fill=MUTED, font=MONO))
    o.append(T(x + w - 16, y + 81, change(False, '70%'), size=15, font=MONO, anchor='end', raw=True))
    return ''.join(o), (w, h)


def card_wide(x, y, uid, kind='market'):
    w, h = 640, 78
    o = [card_frame(x, y, w, h)]
    o.append(T(x + 16, y + 31, 'Riemann Hypothesis for Diri…', size=16))
    o.append(T(x + 16, y + 57, 'due 25.11.27' if kind == 'market' else E_LABEL, size=13, fill=SUBTLE))
    o.append(verifier(x + 238, y + 57))
    if kind == 'market':
        o.append(spark(x + 268, y + 12, 240, 42, SPARK, uid))
        o.append(T(x + w - 16, y + 32, '2,900 \\$', size=12.5, fill=MUTED, font=MONO, anchor='end'))
        o.append(T(x + w - 16, y + 58, change(False, '70%'), size=15, font=MONO, anchor='end', raw=True))
    else:
        o.append(prediction(x + 268, y + 10, 240, 46, mini=True))
        o.append(T(x + w - 16, y + 32, '4,630 \\$', size=12.5, fill=MUTED, font=MONO, anchor='end'))
        o.append(T(x + w - 16, y + 58, change(True, '5d'), size=15, font=MONO, anchor='end', raw=True))
    return ''.join(o), (w, h)


def card_large(x, y, uid, kind='market'):
    w, h = 640, 150
    o = [card_frame(x, y, w, h)]
    o.append(T(x + 16, y + 34, 'Riemann Hypothesis for Dirich…', size=17))
    o.append(T(x + 16, y + 64, 'due 25.11.27' if kind == 'market' else E_LABEL, size=13, fill=SUBTLE))
    o.append(verifier(x + 262, y + 64))
    if kind == 'market':
        o.append(T(x + 16, y + 92, '2,900 \\$', size=12.5, fill=MUTED, font=MONO))
        o.append(T(x + 262, y + 92, change(False, '70%'), size=15, font=MONO, anchor='end', raw=True))
        o.append(spark(x + 296, y + 21, w - 312, 102, SPARK, uid))
    else:
        o.append(T(x + 16, y + 92, '4,630 \\$', size=12.5, fill=MUTED, font=MONO))
        o.append(T(x + 262, y + 92, change(True, '5d'), size=15, font=MONO, anchor='end', raw=True))
        o.append(prediction(x + 318, y + 21, w - 338, 104, mini=False, compact=True))
    return ''.join(o), (w, h)


# ---------------------------------------------------------------- prediction plot

PRED = [(0.0, 0.14), (0.09, 0.15), (0.26, 0.33), (0.40, 0.22), (0.62, 0.60), (0.83, 0.82), (1.0, 0.90)]
PRED_START, PRED_END = datetime.date(2027, 11, 18), datetime.date(2027, 12, 30)  # 'today' and the last deadline


def expected_t(pts):
    """Expected solve time, on the plot's 0..1 time axis.

    Each market's price is P(solved by its deadline), so the prices sample a CDF. The probability mass between
    two consecutive deadlines is the rise in price, placed at the middle of that interval; prices are first made
    monotone (a dip carries no mass). The mean is conditional on a solve by the last deadline: the remaining
    1 - p_last of "not by then" has no date to average.
    """
    markets = pts[1:]  # pts[0] is 'today', where the line starts
    prev_t, prev_p, num = 0.0, 0.0, 0.0
    for t, p in markets:
        p = max(p, prev_p)
        num += (p - prev_p) * (prev_t + t) / 2
        prev_t, prev_p = t, p
    return num / prev_p


def t_to_date(t):
    return PRED_START + datetime.timedelta(days=round(t * (PRED_END - PRED_START).days))


E_DATE = t_to_date(expected_t(PRED)).strftime('%d.%m.%y')
E_LABEL = '𝔼 ' + E_DATE


def prediction(x, y, w, h, mini=False, compact=False, pts=PRED, e_label=E_LABEL, ends=('today', '30.12.27')):
    """One dot per market deadline at its price; vertical line at the expected solve date."""
    o = []
    xy = [(x + w * t, y + h * (1 - p)) for t, p in pts]
    mid = y + h / 2
    o.append(L(x, y + h, x + w, y + h, RULE))
    o.append(L(x, mid, x + w, mid, RULE, extra='stroke-dasharray="3 3"'))
    if not mini:
        o.append(L(x, y, x + w, y, RULE_SOFT))
        o.append(L(x, y, x, y + h, RULE))
        for v, yy in ((1, y), (.5, mid), (0, y + h)):
            o.append(T(x - 6, yy + 4, f'{v:g}'.replace('.', ','), size=10, fill=FAINT, font=MONO, anchor='end'))
    ex = x + w * expected_t(pts)
    if ex:
        o.append(L(ex, y - 2, ex, y + h, ACCENT, 1, extra='stroke-opacity=".45"'))
    o.append(P(poly(xy), stroke=ACCENT, sw=1.6))
    for px, py in xy[1:]:
        o.append(C(px, py, 2.6 if mini else 3.2, fill=CARD, stroke=ACCENT, sw=1.5))
    size = 9 if mini or compact else 10.5
    if ex:
        o.append(T(ex, y + h + size + 3, e_label, size=size, fill=ACCENT, font=MONO, anchor='middle'))
    o.append(T(x, y + h + size + 3, ends[0], size=size, fill=FAINT, font=MONO))
    o.append(T(x + w, y + h + size + 3, ends[1], size=size, fill=FAINT, font=MONO, anchor='end'))
    return ''.join(o)


# ================================================================ 1. market card

def market_card():
    o = [heading(40, 46, 'Market card', 'one challenge + one deadline · four sizes')]
    X = 60
    o.append(label(X, 110, 'thin'))
    s, _ = card_thin(X, 120)
    o.append(s)
    o.append(note(560, 112, 'volume', X + 410 - 40, 118, size=12))
    o.append(note(560, 160, 'current price;\nrecent change coloured green/red', X + 412, 164))
    o.append(note(X + 6, 214, 'left aligned', X + 30, 188))
    o.append(note(X + 200, 220, 'right aligned', X + 250, 188))

    o.append(label(X, 280, 'narrow'))
    s, _ = card_narrow(X, 290)
    o.append(s)
    o.append(note(400, 314, 'ellipsis at end', X + 282, 312))
    o.append(note(400, 350, 'official verifier marker —\nhover for verifier card', X + 282, 340))

    o.append(label(X, 440, 'wide'))
    s, _ = card_wide(X, 450, 'w')
    o.append(s)
    o.append(note(X + 420, 572, 'price history, green above / red below 50%', X + 400, 512, anchor='middle'))

    o.append(label(X, 620, 'large'))
    s, _ = card_large(X, 630, 'l')
    o.append(s)
    return svg(800, 820, ''.join(o), 'Market card mockups: thin, narrow, wide and large')


# ================================================================ 2. challenge card

def challenge_card():
    o = [heading(40, 46, 'Challenge card', 'like the market card, but summarising all of a challenge’s markets')]
    X = 60
    o.append(label(X, 110, 'thin'))
    s, _ = card_thin(X, 120, 'challenge')
    o.append(s)
    o.append(note(X + 16, 214, 'expected solve date, from all the challenge’s markets', X + 40, 172))
    o.append(note(560, 166, 'change of 𝔼 (here: 5 days later)', X + 412, 164))

    o.append(label(X, 240, 'narrow'))
    s, _ = card_narrow(X, 250, 'challenge')
    o.append(s)
    s, _ = card_narrow(X + 320, 250, 'next')
    o.append(s)
    o.append(note(X + 296, 372, 'alternative: the earliest market and its price', X + 314, 299, bend=-0.35))

    o.append(label(X, 400, 'wide'))
    s, _ = card_wide(X, 410, 'cw', 'challenge')
    o.append(s)
    o.append(note(X + 400, 534, 'prediction plot replaces the price history', X + 400, 494, anchor='middle'))

    o.append(label(X, 580, 'large'))
    s, _ = card_large(X, 590, 'cl', 'challenge')
    o.append(s)

    # The prediction plot, explained.
    Y = 790
    o.append(label(X, Y, 'prediction plot'))
    o.append(R(X, Y + 12, 620, 230, rx=6, fill=CARD, stroke=RULE))
    o.append(prediction(X + 50, Y + 40, 380, 160))
    o.append(T(X + 462, Y + 50, 'One dot per market', size=13, fill=INK))
    o.append(T(X + 462, Y + 68, 'deadline, at its price.', size=13, fill=INK))
    o.append(T(X + 462, Y + 96, 'Shows every current', size=13, fill=SUBTLE))
    o.append(T(X + 462, Y + 114, 'belief at a glance (but', size=13, fill=SUBTLE))
    o.append(T(X + 462, Y + 132, 'not their history).', size=13, fill=SUBTLE))
    o.append(T(X + 462, Y + 170, 'A challenge with a single', size=12, fill=MUTED, extra='font-style="italic"'))
    o.append(T(X + 462, Y + 186, 'market uses the market', size=12, fill=MUTED, extra='font-style="italic"'))
    o.append(T(X + 462, Y + 202, 'card instead.', size=12, fill=MUTED, extra='font-style="italic"'))
    return svg(800, 1060, ''.join(o), 'Challenge card mockups and the prediction plot')


# ================================================================ 3. header bar

def header(x, y, w, active=None):
    h = 64
    o = [R(x, y, w, h, fill=BG), L(x, y + h, x + w, y + h, RULE)]
    # The wordmark "qedmarket ∎", with the proportions of components/logo-animation.ts: textLength pins the
    # word to Georgia's width so the square lands a thin space after it, sitting on the baseline, in any font.
    o.append(T(x + 24, y + 40, 'qedmarket', size=24, fill=INK, extra='textLength="105.4" lengthAdjust="spacingAndGlyphs"'))
    o.append(R(x + 24 + 109.4, y + 28, 12, 12, fill=INK))
    links = ['Markets', 'Portfolio', 'Ranking', 'Open', 'Submit']
    pos = []
    # Fixed slots, each link centred in its own, so the spacing holds whatever font renders it.
    slots = [80, 88, 82, 60, 70]
    lx = x + w * 0.31
    for name, sw_ in zip(links, slots):
        col = INK if name == active else '#1d1d1da6'
        cxl = lx + sw_ / 2
        o.append(T(cxl, y + 39, name, size=15, fill=col, anchor='middle'))
        pos.append(cxl)
        lx += sw_
    o.append(T(x + w - 130, y + 39, '3,000 \\$', size=13, fill=INK, font=MONO, anchor='end'))
    # user glyph
    ux = x + w - 112
    o.append(C(ux + 6, y + 29, 4.2, fill='none', stroke=INK, sw=1.3))
    o.append(P(f'M{ux - 1},{y + 42} Q{ux + 6},{y + 31} {ux + 13},{y + 42}', stroke=INK, sw=1.3))
    o.append(T(ux + 20, y + 39, '@gandalf', size=15, fill=INK))
    return ''.join(o), pos


def header_bar():
    W = 1100
    o = [heading(40, 46, 'Header bar')]
    s, pos = header(40, 110, W - 80)
    o.append(R(40, 110, W - 80, 64, fill='none', stroke=RULE))
    o.append(s)
    o.append(note(pos[0], 86, 'market list', pos[0], 128, anchor='middle'))
    o.append(note(pos[2], 86, 'user ranking', pos[2], 128, anchor='middle'))
    o.append(note(pos[4] + 20, 74, 'submit a solution', pos[4], 128, anchor='middle'))
    o.append(note(W - 210, 86, 'click to open portfolio', W - 230, 128, anchor='middle'))
    o.append(note(80, 216, 'click for dashboard', 110, 158))
    o.append(note(pos[1], 216, 'my positions', pos[1], 158, anchor='middle'))
    o.append(note(pos[3], 216, 'open a market', pos[3], 158, anchor='middle'))
    o.append(note(W - 90, 216, 'click for settings', W - 110, 158, anchor='middle'))
    return svg(W, 250, ''.join(o), 'Header bar mockup')


# ================================================================ 4. trading widget

TW_DATES = ['27.11.27', '18.12.27', '15.01.28', '31.03.28']
TW_SPAN = 144  # days shown: today (18.11.27) to 10.04.28
TW_T = [d / TW_SPAN for d in (9, 30, 58, 133)]
TW_MARKET = [0.12, 0.31, 0.38, 0.71]
TW_YOURS = [0.05, 0.55, 0.20, 0.60]


def trading_widget(x, y, cw, pw, notes=False):
    """Chart of your belief against the market (cw wide) | the order panel (pw wide)."""
    pad, yl = 24, 36
    w = pad + yl + cw + pad + pad + pw + pad
    h = 340
    o = [R(x, y, w, h, rx=8, fill=CARD, stroke=RULE)]

    # ---- chart
    cx = x + pad + yl
    o.append(L(cx, y + 34, cx + 18, y + 34, ACCENT, 2.4))
    o.append(T(cx + 24, y + 38, 'your belief', size=11.5, fill=SUBTLE, font=SANS))
    o.append(L(cx + 104, y + 34, cx + 122, y + 34, MUTED, 1.2, extra='stroke-dasharray="5 3"'))
    o.append(T(cx + 128, y + 38, 'market', size=11.5, fill=SUBTLE, font=SANS))
    cy, ch = y + 66, 210
    for v, yy in (('1', cy), ('0,5', cy + ch / 2), ('0', cy + ch)):
        o.append(L(cx, yy, cx + cw, yy, RULE if v != '1' else RULE_SOFT,
                   extra='stroke-dasharray="3 3"' if v == '0,5' else ''))
        o.append(T(cx - 8, yy + 4, v, size=10, fill=FAINT, font=MONO, anchor='end'))
    xs = [cx + cw * t for t in TW_T]
    # regular time markers: the 1st of each month, labelled under the axis
    o.append(T(cx, cy + ch + 18, 'today', size=10, fill=FAINT, font=MONO))
    for d, lab in ((13, '01.12'), (44, '01.01'), (75, '01.02'), (104, '01.03'), (135, '01.04')):
        mx = cx + cw * d / TW_SPAN
        o.append(L(mx, cy, mx, cy + ch, RULE_SOFT))
        if mx - cx > 48:
            o.append(T(mx, cy + ch + 18, lab, size=10, fill=FAINT, font=MONO, anchor='middle'))
    # market deadlines: dashed, labelled above the plot
    for i, (px, d) in enumerate(zip(xs, TW_DATES)):
        sel = i == 1
        o.append(L(px, cy, px, cy + ch, ACCENT if sel else RULE_STRONG, extra='stroke-dasharray="3 3"' + (' stroke-opacity=".6"' if sel else '')))
        o.append(T(px, cy - 7, d[:5], size=10, fill=ACCENT if sel else FAINT, font=MONO, anchor='middle',
                   weight='bold' if sel else None))
    m = [(cx, cy + ch * (1 - .08))] + [(px, cy + ch * (1 - v)) for px, v in zip(xs, TW_MARKET)] + [(cx + cw, cy + ch * (1 - .74))]
    o.append(P(smooth(m), stroke=MUTED, sw=1.2, extra='stroke-dasharray="5 3"'))
    yp = [(px, cy + ch * (1 - v)) for px, v in zip(xs, TW_YOURS)]
    for (px, py), v in zip(yp, TW_MARKET):
        my = cy + ch * (1 - v)
        o.append(L(px, py, px, my, UP if py < my else DOWN, 4, extra='stroke-opacity=".22"'))
        o.append(C(px, my, 2.4, fill=MUTED))
    o.append(P(poly(yp), stroke=ACCENT, sw=2.4))
    for i, (px, py) in enumerate(yp):
        if i == 1:
            o.append(C(px, py, 10, fill=ACCENT).replace('/>', ' fill-opacity=".12"/>'))
            o.append(C(px, py, 5.5, fill=CARD, stroke=ACCENT, sw=2.2))
        else:
            o.append(C(px, py, 4.2, fill=ACCENT))

    # ---- divider
    dx = cx + cw + pad
    o.append(L(dx, y + pad, dx, y + h - pad, RULE_SOFT))

    # ---- order panel
    p0 = dx + pad
    pr = p0 + pw

    def caps(tx, ty, s):
        return T(tx, ty, s, size=10, fill=FAINT, font=SANS, extra='letter-spacing="1.2"')

    o.append(caps(p0, y + 38, 'SELECTED MARKET'))
    # date | Yes/No | amount, on one row of 30px controls
    ry = y + 52
    o.append(T(p0, ry + 20, TW_DATES[1], size=15, fill=INK, font=MONO))
    tx = p0 + 92
    o.append(R(tx, ry, 88, 30, rx=15, fill=HL, stroke=RULE))
    o.append(R(tx + 3, ry + 3, 42, 24, rx=12, fill=UP))
    o.append(T(tx + 24, ry + 20, 'Yes', size=12.5, fill='#fff', font=SANS, anchor='middle', weight='600'))
    o.append(T(tx + 66, ry + 20, 'No', size=12.5, fill=MUTED, font=SANS, anchor='middle'))
    o.append(R(pr - 96, ry, 96, 30, rx=4, fill=CARD, stroke=RULE_STRONG))
    o.append(T(pr - 86, ry + 20, '+300', size=14, fill=INK, font=MONO))
    o.append(T(pr - 10, ry + 20, '\\$', size=12, fill=MUTED, font=MONO, anchor='end'))
    o.append(T(p0, ry + 52, '31% → 55% · pays 690 \\$ if solved by then', size=11, fill=MUTED, font=SANS))
    o.append(L(p0, y + 122, pr, y + 122, RULE_SOFT))

    # staged trades
    o.append(caps(p0, y + 146, 'STAGED TRADES'))
    rows = [('+300', 'Yes', TW_DATES[1], True), ('+200', 'No', TW_DATES[0], False), ('−100', 'Yes', TW_DATES[3], False)]
    for i, (amt, side, d, cur) in enumerate(rows):
        rt = y + 156 + i * 28
        if cur:
            o.append(R(p0 - 8, rt, pw + 16, 26, rx=4, fill=HL))
        o.append(T(p0 + 42, rt + 18, amt, size=13, fill=INK, font=MONO, anchor='end'))
        o.append(T(p0 + 58, rt + 18, side, size=13, fill=UP if side == 'Yes' else DOWN, font=SANS))
        o.append(T(p0 + 104, rt + 18, d, size=13, fill=SUBTLE, font=MONO))
        o.append(T(pr, rt + 18, '×', size=14, fill=FAINT, font=SANS, anchor='end'))

    # warning, then total and Bet
    wy = y + 252
    o.append(R(p0 - 8, wy, pw + 16, 28, rx=4, fill='#fdf6e8', stroke='#ecd9b0'))
    o.append(T(p0, wy + 18, '⚠  User content — read the full source first.', size=11, fill='#7a5410', font=SANS))
    by = y + h - pad - 32
    o.append(T(p0, by + 21, 'Contract', size=13, fill=ACCENT, font=SERIF, extra='text-decoration="underline"'))
    o.append(T(pr - 112, by + 21, 'total 400 \\$', size=12.5, fill=SUBTLE, font=MONO, anchor='end'))
    o.append(R(pr - 96, by, 96, 32, rx=4, fill=ACCENT))
    o.append(T(pr - 48, by + 21, 'Bet', size=14, fill='#fff', font=SANS, anchor='middle', weight='600'))

    anchors = dict(chart_top=(cx + cw * 0.42, y), chart_bottom=(cx + cw * 0.2, y + h),
                   controls=(x + w, ry + 15), staged=(x + w, y + 198), warn=(x + w, wy + 14), right=x + w)
    return ''.join(o), (w, h), anchors


RULE_STRONG = '#bbb'


def trading_widget_svg():
    o = [heading(40, 46, 'Trading widget', 'bet on several of a challenge’s markets at once')]
    X, Y = 40, 130
    s, (w, h), a = trading_widget(X, Y, 460, 320)
    o.append(s)
    NX = a['right'] + 28
    o.append(note(a['chart_top'][0], Y - 22, 'drag anywhere to move the closest market’s dot', a['chart_top'][0], Y - 2, anchor='middle'))
    o.append(note(a['chart_bottom'][0], Y + h + 34, 'click a dot to select its market', a['chart_bottom'][0], Y + h + 2, anchor='middle'))
    o.append(note(NX, a['controls'][1] - 4, 'click Yes / No to toggle;\ntype an amount (+ buy, − sell)', a['right'] + 4, a['controls'][1]))
    o.append(note(NX, a['staged'][1] - 4, 'staged trades,\nplaced together with Bet', a['right'] + 4, a['staged'][1]))
    o.append(note(NX, a['warn'][1] - 4, 'security warning above\nthe Bet button (TODO in sketch)', a['right'] + 4, a['warn'][1]))
    o.append(note(X, Y + h + 80, 'Open: adjust or interpolate several markets in one drag (TODO in sketch).', None, None))
    return svg(int(NX + 200), Y + h + 100, ''.join(o), 'Trading widget mockup')


# ================================================================ 5. challenge page

HIST_N = 13
HIST = [walk(HIST_N, 1.3, .30, .12, .10), walk(HIST_N, 4.1, .22, .31, .12),
        walk(HIST_N, 2.2, .52, .38, .10), walk(HIST_N, 0.4, .60, .71, .09)]
HIST_VOL = ['300', '1,450', '2,000', '880']
HIST_CHG = [(False, '12%'), (True, '31%'), (False, '38%'), (True, '71%')]


HIST_DAYS = [9, 30, 58, 133]  # days from today (18.11.27) to each market's deadline


def data_view(X0, X1, ty0, tab='History'):
    """The challenge page's data view: tabs with History / Prediction / Trades, and the 'Solved by' list."""
    o = []
    tabs = [(n, n == tab) for n in ('History', 'Prediction', 'Trades')]
    tx = X0
    for name, on in tabs:
        tw = len(name) * 8 + 24
        if on:
            o.append(R(tx, ty0 - 22, tw, 32, rx=4, fill=CARD, stroke=RULE))
            o.append(L(tx + 1, ty0 + 10, tx + tw - 1, ty0 + 10, CARD, 2))
        o.append(T(tx + tw / 2, ty0 - 1, name, size=14, fill=INK if on else MUTED, anchor='middle'))
        tx += tw + 6
    o.append(L(X0, ty0 + 10, X0 + 500, ty0 + 10, RULE))
    gx, gy, gw, gh = X0 + 30, ty0 + 34, 470, 200
    sx = X0 + 368
    zy = gy + gh + 40
    if tab == 'History':
        # scale toggle
        sx = X0 + 368
        o.append(T(sx - 8, ty0 - 1, 'scale', size=11.5, fill=MUTED, font=SANS, anchor='end'))
        o.append(R(sx, ty0 - 18, 132, 24, rx=12, fill=HL, stroke=RULE))
        o.append(R(sx + 2, ty0 - 16, 64, 20, rx=10, fill=CARD, stroke=RULE))
        o.append(T(sx + 34, ty0 - 2, 'trades', size=11.5, fill=INK, font=SANS, anchor='middle'))
        o.append(T(sx + 99, ty0 - 2, 'time', size=11.5, fill=MUTED, font=SANS, anchor='middle'))

        gx, gy, gw, gh = X0 + 30, ty0 + 34, 470, 200
        for v, yy in (('1', gy), ('0,5', gy + gh / 2), ('0', gy + gh)):
            o.append(L(gx, yy, gx + gw, yy, RULE if v != '0,5' else RULE, extra='' if v != '0,5' else 'stroke-dasharray="3 3"'))
            o.append(T(gx - 8, yy + 4, v, size=10, fill=FAINT, font=MONO, anchor='end'))
        # regular time markers: weekly, from 16.10.27 to today (18.11.27, 33 days)
        for d, lab in ((0, '16.10'), (7, '23.10'), (14, '30.10'), (21, '06.11'), (28, '13.11')):
            xx = gx + gw * d / 33
            if d:
                o.append(L(xx, gy, xx, gy + gh, RULE, extra='stroke-dasharray="2 4"'))
            o.append(T(xx, gy + gh + 16, lab, size=10, fill=FAINT, font=MONO, anchor='start' if d == 0 else 'middle'))
        for k, vals in enumerate(HIST):
            pts = to_pts(vals, gx, gy, gw, gh)
            hl = k == 1
            o.append(P(smooth(pts), stroke=SERIES[k], sw=2.6 if hl else 1.6,
                       extra='' if hl else 'stroke-opacity=".55"'))
            o.append(C(*pts[-1], 3.2, fill=SERIES[k]))
        # hover crosshair on highlighted market
        hx = gx + gw * 0.62
        o.append(L(hx, gy, hx, gy + gh, SUBTLE, 1, extra='stroke-opacity=".4"'))
        hi = round(0.62 * (HIST_N - 1))
        hy = gy + gh * (1 - HIST[1][hi])
        o.append(C(hx, hy, 4, fill=CARD, stroke=SERIES[1], sw=2))
        o.append(R(hx + 8, hy - 34, 108, 26, rx=4, fill=INK))
        o.append(T(hx + 16, hy - 17, f'18.12.27 · {HIST[1][hi] * 100:.0f}%', size=11, fill='#fff', font=MONO))
        o.append(T(gx + gw, gy + gh + 16, 'today', size=10, fill=FAINT, font=MONO, anchor='end'))
        # zoom widget
        zy = gy + gh + 40
        o.append(R(gx, zy - 12, gw, 24, rx=4, fill=HL, stroke=RULE_SOFT))
        o.append(P(smooth(to_pts(HIST[3], gx, zy - 10, gw, 20)), stroke=FAINT, sw=1))
        zx0, zx1 = gx + gw * .25, gx + gw
        o.append(R(zx0, zy - 12, zx1 - zx0, 24, fill=ACCENT, extra='fill-opacity=".08"'))
        for zx in (zx0, zx1 - 4):
            o.append(R(zx, zy - 14, 4, 28, rx=2, fill=ACCENT))
        o.append(T(gx, zy + 28, '10.10.27', size=10, fill=FAINT, font=MONO))
        o.append(T(gx + gw / 2, zy + 28, '25.10.27', size=10, fill=FAINT, font=MONO, anchor='middle'))
        o.append(T(gx + gw, zy + 28, 'today', size=10, fill=FAINT, font=MONO, anchor='end'))

    elif tab == 'Prediction':
        pts = [(0.0, 0.06)] + [(d / HIST_DAYS[-1], p) for d, p in zip(HIST_DAYS, TW_MARKET)]
        e = datetime.date(2027, 11, 18) + datetime.timedelta(days=round(expected_t(pts) * HIST_DAYS[-1]))
        o.append(prediction(gx, gy, gw, gh, pts=pts, e_label='𝔼 ' + e.strftime('%d.%m.%y'), ends=('today', TW_DATES[-1])))
        for k, (t, p) in enumerate(pts[1:]):
            px, py = gx + gw * t, gy + gh * (1 - p)
            if k == 1:
                o.append(C(px, py, 9, fill=SERIES[k]).replace('/>', ' fill-opacity=".18"/>'))
            o.append(C(px, py, 4.5, fill=SERIES[k], stroke=CARD, sw=1.5))
        o.append(T(gx, zy + 8, f'Expected date among solves by {TW_DATES[-1]}; {round((1 - TW_MARKET[-1]) * 100)}% say not solved by then.',
                   size=11.5, fill=MUTED, font=SANS))
    else:
        cols = [(X0, 'TIME', 'start'), (X0 + 100, 'TRADER', 'start'), (X0 + 210, 'MARKET', 'start'),
                (X0 + 318, 'SIDE', 'start'), (X0 + 424, 'AMOUNT', 'end'), (X0 + 500, 'PRICE', 'end')]
        for cxx, name, anc in cols:
            o.append(T(cxx, ty0 + 40, name, size=10, fill=FAINT, font=SANS, anchor=anc, extra='letter-spacing="1"'))
        o.append(L(X0, ty0 + 50, X0 + 500, ty0 + 50, RULE))
        trades = [('18.11 14:02', '@euler_bot', 1, 'Yes', '+300', '29→31%'),
                  ('18.11 13:40', '@skeptic', 0, 'No', '+120', '14→12%'),
                  ('18.11 11:15', '@gandalf', 3, 'Yes', '+500', '68→71%'),
                  ('17.11 22:51', '@riemannfan', 2, 'No', '+80', '40→38%'),
                  ('17.11 19:03', '@zeta_agent', 1, 'Yes', '−150', '33→30%'),
                  ('17.11 09:30', '@euler_bot', 3, 'Yes', '+60', '67→68%'),
                  ('16.11 17:12', '@skeptic', 0, 'No', '+200', '18→14%')]
        for i, (when, who, k, side, amt, price) in enumerate(trades):
            rb = ty0 + 76 + i * 28
            if k == 1:
                o.append(R(X0 - 8, rb - 18, 516, 26, rx=4, fill=HL))
            o.append(T(X0, rb, when, size=12, fill=SUBTLE, font=MONO))
            o.append(T(X0 + 100, rb, who, size=13, fill=INK, font=SANS))
            o.append(C(X0 + 214, rb - 4.5, 4, fill=SERIES[k]))
            o.append(T(X0 + 224, rb, TW_DATES[k], size=12, fill=INK, font=MONO))
            o.append(T(X0 + 318, rb, side, size=13, fill=UP if side == 'Yes' else DOWN, font=SANS))
            o.append(T(X0 + 424, rb, amt + ' \\$', size=12.5, fill=INK, font=MONO, anchor='end'))
            o.append(T(X0 + 500, rb, price, size=12.5, fill=SUBTLE, font=MONO, anchor='end'))
        o.append(T(X0 + 250, ty0 + 76 + 7 * 28 + 4, 'Show older trades', size=12.5, fill=ACCENT, font=SANS, anchor='middle'))

    # solved by list
    SX = X1 - 250
    o.append(T(SX, ty0 + 2, 'Solved by …?', size=19))
    o.append(L(SX, ty0 + 10, X1, ty0 + 10, RULE))
    for k in range(4):
        ry = ty0 + 46 + k * 34
        if k == 1:
            o.append(R(SX - 8, ry - 20, 258, 30, rx=4, fill=HL))
        o.append(C(SX + 4, ry - 5, 4.5, fill=SERIES[k]))
        o.append(T(SX + 16, ry, TW_DATES[k], size=13, fill=INK, font=MONO))
        o.append(T(SX + 160, ry, HIST_VOL[k] + ' \\$', size=12, fill=MUTED, font=MONO, anchor='end'))
        up, s = HIST_CHG[k]
        o.append(T(X1, ry, change(up, s), size=13.5, font=MONO, anchor='end', raw=True))
    # bottom-aligned with the data block (the zoom bar)
    o.append(R(X1 - 86, zy - 18, 86, 30, rx=4, fill=CARD, stroke=RULE_STRONG))
    o.append(T(X1 - 43, zy + 2, '+ Open', size=13.5, fill=INK, font=SANS, anchor='middle'))

    return ''.join(o), dict(sx=sx, gx=gx, gy=gy, gw=gw, gh=gh, zy=zy)


def challenge_page():
    W, H = 1320, 1960
    o = []
    # browser-ish frame
    o.append(R(20, 20, 900, H - 40, rx=10, fill=BG, stroke=RULE, extra='filter="url(#sh)"'))
    hs, _ = header(21, 21, 898)
    o.append(hs)
    X0, X1 = 60, 880   # content column
    NX = 950           # notes column

    # ---- title row
    y = 178
    o.append(T(X0, y - 38, 'Riemann Hypothesis for', size=32))
    o.append(T(X0, y, 'Dirichlet L-functions', size=32))
    ix = X0 + 419  # fixed: right-aligned in the left column, on the first title line
    iy = y - 38
    # share icon
    o.append(R(ix, iy - 22, 26, 26, rx=4, fill=CARD, stroke=RULE))
    o.append(P(f'M{ix + 13},{iy - 4} l0,-12 m-4,4 l4,-4 l4,4 M{ix + 7},{iy - 10} l0,8 l12,0 l0,-8', stroke=SUBTLE, sw=1.3))
    # star button
    sx = ix + 34
    o.append(R(sx, iy - 22, 56, 26, rx=4, fill=CARD, stroke=RULE))
    o.append(T(sx + 9, iy - 4, '☆', size=14, fill=SUBTLE, font=SANS))
    o.append(T(sx + 28, iy - 4, '1k', size=12.5, fill=INK, font=MONO))
    # traders count
    tx = sx + 66
    o.append(C(tx + 6, iy - 14, 3.6, fill='none', stroke=SUBTLE, sw=1.2))
    o.append(P(f'M{tx},{iy - 3} Q{tx + 6},{iy - 12} {tx + 12},{iy - 3}', stroke=SUBTLE, sw=1.2))
    o.append(T(tx + 17, iy - 4, '341', size=12.5, fill=INK, font=MONO))
    # submit
    o.append(R(X1 - 104, y - 64, 104, 34, rx=4, fill=CARD, stroke=ACCENT, sw=1.5))
    o.append(T(X1 - 52, y - 42, 'Submit proof', size=14, fill=ACCENT, font=SERIF, anchor='middle'))

    # tags (horizontally scrollable)
    ty = y + 30
    tags = ['number-theory', 'analysis', 'zeta-function', 'millennium', 'complex-analysis', 'primes']
    tgx = X0
    o.append(f'<clipPath id="tagclip"><rect x="60" y="{ty - 20}" width="520" height="40"/></clipPath><g clip-path="url(#tagclip)">')
    for tg in tags:
        tw = len(tg) * 6.7 + 18
        o.append(R(tgx, ty - 15, tw, 22, rx=11, fill=HL, stroke=RULE_SOFT))
        o.append(T(tgx + 9, ty, tg, size=11.5, fill=SUBTLE, font=SANS))
        tgx += tw + 6
    o.append('</g>')
    o.append(f'<linearGradient id="fade" x1="0" x2="1"><stop offset="0" stop-color="{BG}" stop-opacity="0"/><stop offset="1" stop-color="{BG}"/></linearGradient>')
    o.append(R(520, ty - 16, 62, 26, fill='url(#fade)'))

    # meta column (right)
    MX = X1 - 220
    my = y + 40
    o.append(T(MX, my, 'created', size=12, fill=MUTED))
    o.append(T(MX + 60, my, '10.10.27', size=12.5, fill=INK, font=MONO))
    o.append(T(MX, my + 20, 'by', size=12, fill=MUTED))
    o.append(T(MX + 60, my + 20, '@gandalf', size=13, fill=INK))
    o.append(T(X1, my + 20, 'Report', size=11.5, fill=MUTED, font=SANS, anchor='end', extra='text-decoration="underline"'))
    vy = my + 60
    o.append(R(MX - 12, vy - 22, 232, 78, rx=6, fill=CARD, stroke=RULE))
    o.append(T(MX, vy, 'Lean 4', size=16, fill=INK))
    o.append(check(MX + 64, vy - 5))
    o.append(T(MX, vy + 22, 'v11.3 · 6a537e', size=12, fill=SUBTLE, font=MONO))
    o.append(T(MX, vy + 42, 'by qedmarket', size=12, fill=MUTED))
    o.append(check(MX + 86, vy + 38, r=5.5))
    o.append(T(X1 - 10, vy + 42, 'details ›', size=11.5, fill=ACCENT, font=SANS, anchor='end'))

    # description (left column)
    dy = y + 78
    o.append(T(X0, dy, 'Description', size=13, fill=MUTED, font=SANS, extra='letter-spacing=".5"'))
    o.append(R(X0 + 88, dy - 12, 64, 17, rx=3, fill='#fbeaea', stroke='#e7b9b9'))
    o.append(T(X0 + 120, dy, 'untrusted', size=10.5, fill=DOWN, font=SANS, anchor='middle'))
    # wrapped to fill the 560px source box in Georgia 14.5px (~78 characters a line)
    lines = ['Every non-trivial zero of every Dirichlet L-function has real part 1/2: the', 'generalized Riemann Hypothesis for Dirichlet characters, stated with Mathlib’s', 'DirichletCharacter.LFunction. A proof must not add axioms beyond propext,', 'Quot.sound and Classical.choice.']
    for i, ln in enumerate(lines):
        o.append(T(X0, dy + 24 + i * 21, ln, size=14.5, fill=INK))

    # theorem box (left column); the source link aligned to its left edge
    cy0 = dy + 119
    o.append(R(X0, cy0, 560, 92, rx=6, fill='#f7f7f5', stroke=RULE))
    K, F, Ty = '#8a3fb5', '#1f4e8c', '#1a7f37'
    ind = '\u00a0' * 4
    code = [
        f'<tspan fill="{K}">theorem</tspan> <tspan fill="{F}">grh_dirichlet</tspan> {{N : <tspan fill="{Ty}">ℕ</tspan>}} (χ : <tspan fill="{Ty}">DirichletCharacter ℂ N</tspan>)',
        f'{ind}(s : <tspan fill="{Ty}">ℂ</tspan>) (hs : χ.LFunction s = 0) (hs1 : s ≠ 1)',
        f'{ind}(htriv : ∀ n : <tspan fill="{Ty}">ℕ</tspan>, s ≠ -n) :',
        f'{ind}s.re = 1 / 2 := <tspan fill="{K}">by</tspan> <tspan fill="{MUTED}">sorry</tspan>',
    ]
    for i, c in enumerate(code):
        o.append(T(X0 + 16, cy0 + 24 + i * 19, c, size=12.5, fill=INK, font=MONO, raw=True))
    o.append(T(X0, cy0 + 116, f'<tspan text-decoration="underline" fill="{ACCENT}">→ view full source</tspan>'
                              f'<tspan fill="{MUTED}" font-size="12.5"> (5k lines)</tspan>', size=13.5, raw=True))

    # ---- data view
    ty0 = cy0 + 162
    dv, d = data_view(X0, X1, ty0)
    o.append(dv)
    sx, gx, gw, zy = d['sx'], d['gx'], d['gw'], d['zy']

    # ---- trading widget
    twy = zy + 60
    tws, (tww, twh), twa = trading_widget(X0 - 10, twy, 380, 300)
    o.append(f'<g transform="translate({X0 - 10} {twy}) scale({(X1 - X0 + 20) / tww:.4f}) translate({-(X0 - 10)} {-twy})">{tws}</g>')
    twh_s = twh * (X1 - X0 + 20) / tww

    # ---- related
    ry0 = twy + twh_s + 54
    o.append(T(X0, ry0, 'Related', size=17))
    rel = ['Goldbach conjecture', 'Twin prime conjecture', 'Collatz conjecture']
    rx = X0 + 86
    for i, r in enumerate(rel):
        rw = len(r) * 7.2 + 26
        o.append(R(rx, ry0 - 20, rw, 30, rx=4, fill=CARD, stroke=RULE))
        o.append(T(rx + 13, ry0, r, size=13.5, fill=INK))
        rx += rw + 8
    o.append(T(rx + 4, ry0, '…', size=15, fill=MUTED))

    # ---- discussion
    dy0 = ry0 + 58
    o.append(T(X0, dy0, 'Discussion', size=17))
    o.append(T(X0 + 140, dy0, 'sort', size=12, fill=MUTED, font=SANS))
    o.append(R(X0 + 170, dy0 - 16, 92, 24, rx=4, fill=CARD, stroke=RULE_STRONG))
    o.append(T(X0 + 180, dy0, 'Relevant', size=12.5, fill=INK, font=SANS))
    o.append(T(X0 + 252, dy0, '▾', size=11, fill=MUTED, font=SANS, anchor='end'))
    o.append(R(X0 + 280, dy0 - 16, 330, 24, rx=4, fill=CARD, stroke=RULE))
    o.append(C(X0 + 294, dy0 - 5, 4.5, fill='none', stroke=FAINT, sw=1.4))
    o.append(L(X0 + 297.5, dy0 - 1.5, X0 + 301, dy0 + 2, FAINT, 1.4))
    o.append(T(X0 + 308, dy0, 'Search comments', size=12.5, fill=FAINT, font=SANS))
    o.append(R(X1 - 104, dy0 - 12, 13, 13, rx=2, fill=ACCENT))
    o.append(P(f'M{X1 - 101},{dy0 - 6} l3,3 l5,-6', stroke='#fff', sw=1.6))
    o.append(T(X1, dy0, 'Show agents', size=12.5, fill=INK, font=SANS, anchor='end'))

    comments = [
        (0, '@riemannfan', '2d', False, 'The statement excludes s = 1 explicitly — good, otherwise the pole', 'would make it vacuous. Did anyone check the trivial-zero clause?', 42),
        (1, '@euler_bot', '2d', True, 'Yes: htriv excludes exactly the trivial zeros, as Mathlib does (diffed', 'at commit 6a537e).', 17),
        (2, '@riemannfan', '1d', False, 'Thanks, that settles it for me.', None, 3),
        (0, '@skeptic', '5h', False, 'The 27.11 market at 12% still looks far too high to me.', None, 9),
    ]
    cy = dy0 + 38
    for depth, who, when, agent, l1, l2, votes in comments:
        cx = X0 + depth * 26
        if depth:
            o.append(L(cx - 14, cy - 18, cx - 14, cy + (36 if l2 else 18), RULE, 1.5))
        o.append(T(cx, cy, who, size=13, fill=INK, font=SANS, weight='600'))
        nx = cx + len(who) * 7.4 + 8
        if agent:
            o.append(R(nx, cy - 11, 40, 15, rx=3, fill='#eef3fa', stroke='#c8d6ea'))
            o.append(T(nx + 20, cy, 'agent', size=10, fill=ACCENT, font=SANS, anchor='middle'))
            nx += 48
        o.append(T(nx, cy, f'· {when}', size=12, fill=MUTED, font=SANS))
        o.append(T(cx, cy + 20, l1, size=14, fill=INK))
        if l2:
            o.append(T(cx, cy + 38, l2, size=14, fill=INK))
        fy = cy + (58 if l2 else 40)
        o.append(T(cx, fy, f'▲ {votes} ▼', size=11.5, fill=MUTED, font=SANS))
        o.append(T(cx + 70, fy, 'Reply', size=11.5, fill=MUTED, font=SANS))
        o.append(T(cx + 114, fy, '😀 +', size=11.5, fill=MUTED, font=SANS))
        cy = fy + 34
    o.append(T(X0 + 26, cy - 8, '+ 3 more replies', size=12.5, fill=ACCENT, font=SANS))
    end_y = cy + 30

    # ---- notes column
    o.append(T(NX, 70, 'Challenge page', size=22))
    o.append(T(NX, 92, 'content column ≈ 75 characters wide', size=12.5, fill=MUTED, extra='font-style="italic"'))
    marks = [
        (ix + 156, iy - 9, 'Share · star count (click to follow/star) ·\nunique trader count.'),
        (586, ty - 18, 'Tags scroll horizontally.'),
        (X1 + 12, my - 4, 'Creator, and Report for misleading\nchallenges.'),
        (X0 + 168, dy - 4, 'Hover “untrusted”: this is unverified user\ncontent — always read the full source. Links\na common-pitfalls page (verifying your\nunderstanding, common scam tactics).'),
        (X1 + 12, vy - 18, 'Verifier card: hover the tick to explain the\nofficial marker; version + commit; click\nanywhere to open the verifier page.'),
        (X0 + 572, cy0 + 4, 'Highlighted code view. “View full source”\nshows all technical details; opens the\nsource on GitHub with lines highlighted,\nelse downloads the source archive.'),
        (X0 - 14, ty0 - 24, 'Tabs. History: price graph · Prediction:\nprediction plot · Trades: trade list as a table.'),
        (sx + 146, ty0 - 6, 'Switch between trade and time scale.'),
        (X1 + 12, ty0 + 60, 'Hover a market: details (creation, liquidity…),\nhighlights its line in the graph and its dot in\nthe trading widget. Click keeps it selected\nand allows direct bets in the trading widget.'),
        (X1 - 98, zy - 3, 'Open a new market on this challenge,\nwith a new deadline.'),
        (gx + gw + 14, zy, 'Manifold-style zoom; regular time markers.'),
        (X1 + 22, twy + 12, 'Trading widget — see its own mockup.\nSecurity warning above the Bet button.'),
        (rx + 34, ry0 - 6, 'Hover a title for its challenge card;\nscrolls horizontally.'),
        (X0 + 216, dy0 - 30, 'Sort: Relevant / Newest / Oldest. “Relevant”\nis computed from emoji reactions, recency\nand replies.'),
        (X1 - 120, dy0 + 34, 'Reddit-style discussion: nested comments,\nsorting within a level, collapsed sub-threads.\nAgents can be hidden.'),
    ]
    marks.sort(key=lambda m: (m[1], m[0]))
    ny = 150
    for n, (mx_, my_, text) in enumerate(marks, 1):
        o.append(C(mx_, my_, 9, fill=NOTE))
        o.append(T(mx_, my_ + 4, str(n), size=11, fill='#fff', font=SANS, anchor='middle', weight='700'))
        ny = max(ny, my_)
        o.append(C(NX + 9, ny - 4, 9, fill=NOTE))
        o.append(T(NX + 9, ny, str(n), size=11, fill='#fff', font=SANS, anchor='middle', weight='700'))
        for i, line in enumerate(text.split('\n')):
            o.append(T(NX + 26, ny + i * 17, line, size=12.5, fill=INK, font=SANS))
        ny += len(text.split('\n')) * 17 + 16

    H = int(end_y + 40)
    o[0] = R(20, 20, 900, H - 40, rx=10, fill=BG, stroke=RULE, extra='filter="url(#sh)"')
    return svg(W, H, ''.join(o), 'Challenge page mockup')


def challenge_tabs():
    o = [heading(40, 46, 'Challenge page — data view tabs', 'Prediction and Trades; History is on the page mockup')]
    X0, X1 = 40, 860
    y = 120
    for tab in ('Prediction', 'Trades'):
        o.append(label(X0, y, tab + ' tab'))
        dv, _ = data_view(X0, X1, y + 50, tab)
        o.append(dv)
        y += 400
    return svg(900, y - 10, ''.join(o), 'Challenge page data view: Prediction and Trades tabs')


for name, fn in [('market-card', market_card), ('challenge-card', challenge_card), ('header-bar', header_bar),
                 ('trading-widget', trading_widget_svg), ('challenge-page', challenge_page), ('challenge-tabs', challenge_tabs)]:
    with open(os.path.join(OUT, name + '.svg'), 'w') as f:
        f.write(fn())
    print(name)
