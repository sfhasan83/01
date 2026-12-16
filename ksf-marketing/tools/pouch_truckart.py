"""KSF 'Truck Art Limited Edition' pouch concepts (flat front panel + mockup board)."""
import math, sys
from PIL import Image, ImageDraw, ImageFont, ImageFilter

D = '/tmp/claude-0/w/'
OUT = sys.argv[1] if len(sys.argv) > 1 else D + 'out/'
ANTON = D + 'fonts/Anton-Regular.ttf'
NAST = D + 'fonts/NotoNastaliqUrdu%5Bwght%5D.ttf'
BRIC = D + 'fonts/BricolageGrotesque%5Bopsz,wdth,wght%5D.ttf'
RAQM = ImageFont.Layout.RAQM

def anton(s): return ImageFont.truetype(ANTON, s)
def bric(s, w=800):
    f = ImageFont.truetype(BRIC, s)
    try: f.set_variation_by_axes([14, 100, w])
    except Exception: pass
    return f
def uf(s, w=700):
    f = ImageFont.truetype(NAST, s, layout_engine=RAQM)
    try: f.set_variation_by_axes([w])
    except Exception: pass
    return f

GOLD = (255, 190, 30); CREAM = (255, 246, 228); WHITE = (255, 255, 255)
PW, PH = 900, 1400   # flat front panel (2x for print-ish detail)

collection = Image.open(D + 'collection.jpg').convert('RGB')
logo = Image.open(D + 'ksf-logo.webp').convert('RGBA')

# hero product crops from current pack art
HERO = {
    'masala': (240, 545, 400, 790),
    'bbq': (515, 520, 625, 700),
    'cheese': (925, 640, 1205, 790),
    'tomato': (1195, 580, 1390, 760),
}

def feather_ellipse(img, blur=18):
    w, h = img.size
    m = Image.new('L', (w, h), 0)
    ImageDraw.Draw(m).ellipse((blur, blur, w - blur, h - blur), fill=255)
    m = m.filter(ImageFilter.GaussianBlur(blur))
    img = img.convert('RGBA'); img.putalpha(m); return img

def petal_flower(d, cx, cy, r, petal, center, n=8, ring=None):
    for i in range(n):
        a = 2 * math.pi * i / n
        px, py = cx + r * 0.55 * math.cos(a), cy + r * 0.55 * math.sin(a)
        d.ellipse((px - r * 0.45, py - r * 0.45, px + r * 0.45, py + r * 0.45), fill=petal, outline=(30, 20, 20), width=3)
    if ring:
        d.ellipse((cx - r * 0.42, cy - r * 0.42, cx + r * 0.42, cy + r * 0.42), fill=ring, outline=(30, 20, 20), width=3)
    d.ellipse((cx - r * 0.24, cy - r * 0.24, cx + r * 0.24, cy + r * 0.24), fill=center, outline=(30, 20, 20), width=3)
    d.ellipse((cx - r * 0.09, cy - r * 0.09, cx + r * 0.09, cy + r * 0.09), fill=WHITE)

def leaf(d, cx, cy, ang, L, col):
    pts = []
    for t in range(0, 21):
        u = t / 20
        x = u * L; y = math.sin(u * math.pi) * L * 0.28
        pts.append((x, y))
    pts += [(x, -y) for x, y in reversed(pts)]
    ca, sa = math.cos(ang), math.sin(ang)
    pts = [(cx + x * ca - y * sa, cy + x * sa + y * ca) for x, y in pts]
    d.polygon(pts, fill=col, outline=(30, 20, 20))

def chevron_band(d, y, h, c1, c2, step=44):
    d.rectangle((0, y, PW, y + h), fill=c1)
    for x in range(-step, PW + step, step):
        d.polygon([(x, y + h), (x + step / 2, y), (x + step, y + h)], fill=c2)
    d.line((0, y, PW, y), fill=(30, 20, 20), width=4)
    d.line((0, y + h, PW, y + h), fill=(30, 20, 20), width=4)

def jhalar(d, y, cols, r=22):
    # scalloped fringe with dangling drops (truck 'jhalar')
    i = 0
    for x in range(0, PW + 2 * r, 2 * r):
        c = cols[i % len(cols)]; i += 1
        d.pieslice((x - r, y - r, x + r, y + r), 0, 180, fill=c, outline=(30, 20, 20), width=3)
        d.line((x, y + r, x, y + r + 18), fill=(30, 20, 20), width=3)
        d.ellipse((x - 7, y + r + 14, x + 7, y + r + 28), fill=GOLD, outline=(30, 20, 20), width=2)

def mirror_dots(d, y, cols, gap=36):
    i = 0
    for x in range(gap // 2, PW, gap):
        c = cols[i % len(cols)]; i += 1
        d.ellipse((x - 9, y - 9, x + 9, y + 9), fill=c, outline=(30, 20, 20), width=2)
        d.ellipse((x - 3, y - 6, x + 2, y - 1), fill=WHITE)

def centered(d, y, text, font, fill, stroke=0, sfill=None):
    d.text((PW // 2, y), text, font=font, fill=fill, anchor='mm', stroke_width=stroke, stroke_fill=sfill)

def urdu(d, xy, text, font, fill, stroke=0, sfill=None):
    d.text(xy, text, font=font, fill=fill, anchor='mm', direction='rtl', language='ur',
           stroke_width=stroke, stroke_fill=sfill)

def badge(d, cx, cy, r, lines, bg, fg):
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(30, 20, 20))
    d.ellipse((cx - r + 7, cy - r + 7, cx + r - 7, cy + r - 7), fill=bg, outline=GOLD, width=5)
    n = len(lines); lh = r * (0.46 if n == 2 else 0.36)
    for i, t in enumerate(lines):
        y = cy + (i - (n - 1) / 2) * lh
        f = anton(int(lh * 0.95))
        while f.getlength(t) > r * 1.45: f = anton(f.size - 2)
        d.text((cx, y), t, font=f, fill=fg, anchor='mm')

def panel(p):
    im = Image.new('RGB', (PW, PH), p['base'])
    d = ImageDraw.Draw(im)
    # diagonal two-tone field
    d.polygon([(0, 520), (PW, 380), (PW, PH), (0, PH)], fill=p['base2'])
    # top seal zone band + chevrons
    chevron_band(d, 0, 70, p['chev'][0], p['chev'][1])
    jhalar(d, 70, p['fringe'])
    # arch frame (truck 'mehrab') behind logo
    d.pieslice((140, 150, PW - 140, 620), 180, 360, fill=p['arch'], outline=(30, 20, 20), width=6)
    d.pieslice((175, 185, PW - 175, 585), 180, 360, fill=p['arch2'], outline=(30, 20, 20), width=4)
    # side vines + flowers
    for side in (0, 1):
        x = 60 if side == 0 else PW - 60
        for k, yy in enumerate(range(230, 1200, 120)):
            ang = (math.pi * 0.15 if (k % 2) else -math.pi * 0.15) + (math.pi if side else 0)
            leaf(d, x, yy, ang - math.pi / 2 * (1 if side == 0 else -1) * 0, 70, p['leaf'])
        for k, yy in enumerate(range(290, 1200, 240)):
            petal_flower(d, x, yy, 46, p['petals'][k % len(p['petals'])], GOLD, ring=p['ring'])
    # logo
    lw = 470
    lg = logo.resize((lw, int(logo.height * lw / logo.width)), Image.LANCZOS)
    im.paste(lg, ((PW - lw) // 2, 165), lg)
    # ribbon: LIMITED EDITION
    ry = 505
    d.polygon([(110, ry), (PW - 110, ry), (PW - 140, ry + 34), (PW - 110, ry + 68), (110, ry + 68), (140, ry + 34)],
              fill=(30, 20, 20))
    d.polygon([(124, ry + 6), (PW - 124, ry + 6), (PW - 150, ry + 34), (PW - 124, ry + 62), (124, ry + 62), (150, ry + 34)],
              fill=GOLD)
    centered(d, ry + 35, 'TRUCK ART  •  LIMITED EDITION', bric(32, 800), (30, 20, 20))
    # flavour name
    centered(d, 640, p['name1'], anton(p.get('s1', 92)), p['title'], 6, (30, 20, 20))
    centered(d, 742, p['name2'], anton(p.get('s2', 120)), WHITE, 7, (30, 20, 20))
    centered(d, 822, p['sub'], bric(32, 700), CREAM, 3, (30, 20, 20))
    # hero product
    box = HERO[p['hero']]
    hero = collection.crop(box)
    hw = 500
    hero = hero.resize((hw, int(hero.height * hw / hero.width)), Image.LANCZOS)
    if hero.height > 340:
        t = (hero.height - 340) // 2; hero = hero.crop((0, t, hw, t + 340))
    if p.get('tint'):
        hero = Image.blend(hero, Image.new('RGB', hero.size, p['tint']), 0.18)
    hero = feather_ellipse(hero, 30)
    # decorative rosette disc behind hero
    cy = 1110
    d.ellipse((PW // 2 - 290, cy - 175, PW // 2 + 290, cy + 175), fill=p['disc'], outline=(30, 20, 20), width=6)
    for i in range(28):
        a = 2 * math.pi * i / 28
        x, y = PW // 2 + 290 * math.cos(a), cy + 175 * math.sin(a)
        d.ellipse((x - 13, y - 13, x + 13, y + 13), fill=p['petals'][i % len(p['petals'])], outline=(30, 20, 20), width=2)
    im.paste(hero, (PW // 2 - hw // 2, cy - hero.height // 2), hero)
    d = ImageDraw.Draw(im)
    # Urdu tagline
    urdu(d, (PW // 2, 895), 'رنگ بھی، کرنچ بھی!', uf(52), GOLD, 4, (30, 20, 20))
    # badge
    badge(d, PW - 165, 1215, 98, p['badge'], p['badge_bg'], WHITE)
    # veg mark
    d.rectangle((70, 1220, 122, 1272), fill=WHITE, outline=(0, 140, 60), width=5)
    d.ellipse((84, 1234, 108, 1258), fill=(0, 140, 60))
    d.text((134, 1232), '100%', font=anton(30), fill=WHITE, anchor='lm', stroke_width=2, stroke_fill=(30, 20, 20))
    d.text((134, 1262), 'VEGETARIAN', font=anton(26), fill=WHITE, anchor='lm', stroke_width=2, stroke_fill=(30, 20, 20))
    # bottom band
    mirror_dots(d, 1318, p['petals'] + [GOLD])
    chevron_band(d, PH - 60, 60, p['chev'][0], p['chev'][1])
    return im

def pouch(flat, scale=0.5):
    """Turn a flat panel into a pillow-pouch mockup with crimps, gloss and shadow."""
    w, h = int(PW * scale), int(PH * scale)
    f = flat.resize((w, h), Image.LANCZOS)
    pad = 60
    W2, H2 = w + pad * 2, h + pad * 2
    out = Image.new('RGBA', (W2, H2), (0, 0, 0, 0))
    # silhouette: pinched at crimps, pillowed in body
    m = Image.new('L', (W2, H2), 0); md = ImageDraw.Draw(m)
    pts = []
    crimp = int(h * 0.05)
    for t in range(0, 101):
        u = t / 100; y = pad + u * h
        bulge = 0 if (y < pad + crimp or y > pad + h - crimp) else math.sin((y - pad - crimp) / (h - 2 * crimp) * math.pi) * 10
        pts.append((pad - bulge, y))
    rpts = [(W2 - x, y) for x, y in reversed(pts)]
    md.polygon(pts + rpts, fill=255)
    # shadow
    sh = m.filter(ImageFilter.GaussianBlur(22))
    shadow = Image.new('RGBA', (W2, H2), (0, 0, 0, 0))
    shadow.putalpha(sh.point(lambda v: int(v * 0.55)))
    out.alpha_composite(shadow, (14, 22))
    body = Image.new('RGBA', (W2, H2), (0, 0, 0, 0))
    body.paste(f, (pad, pad))
    # shading: darker edges + vertical gloss streaks
    shade = Image.new('L', (W2, H2), 0); sd = ImageDraw.Draw(shade)
    for x in range(W2):
        e = min(x - pad, W2 - pad - x) / (w / 2)
        sd.line((x, 0, x, H2), fill=int(max(0, 1 - e * 3.2) * 120))
    dark = Image.new('RGBA', (W2, H2), (0, 0, 0, 255))
    dark.putalpha(shade)
    body.alpha_composite(dark)
    gloss = Image.new('L', (W2, H2), 0); gd = ImageDraw.Draw(gloss)
    for gx, gwid, a in ((0.22, 26, 95), (0.30, 10, 70), (0.74, 18, 60)):
        x = pad + int(w * gx)
        gd.polygon([(x, pad), (x + gwid, pad), (x + gwid + 18, pad + h), (x + 18, pad + h)], fill=a)
    gloss = gloss.filter(ImageFilter.GaussianBlur(9))
    wl = Image.new('RGBA', (W2, H2), (255, 255, 255, 255)); wl.putalpha(gloss)
    body.alpha_composite(wl)
    # crimp lines
    bd = ImageDraw.Draw(body)
    for y0 in (pad, pad + h - crimp):
        for yy in range(y0 + 4, y0 + crimp, 6):
            bd.line((pad, yy, pad + w, yy), fill=(0, 0, 0, 55), width=2)
    body.putalpha(Image.composite(body.getchannel('A'), Image.new('L', (W2, H2), 0), m))
    out.alpha_composite(body)
    return out

PACKS = [
    dict(key='masala_chips', name1='MASALA', name2='CHIPS', sub='FLAVOURED POTATO CHIPS', hero='masala',
         base=(200, 22, 38), base2=(150, 10, 30), chev=((255, 190, 30), (20, 120, 70)),
         fringe=[(20, 140, 80), GOLD, (30, 90, 200), (240, 90, 160)], arch=(20, 120, 70), arch2=(255, 120, 30),
         leaf=(30, 160, 80), petals=[(240, 90, 160), (30, 110, 220), (255, 140, 0)], ring=WHITE,
         title=GOLD, disc=(25, 90, 170), badge=('MADE WITH', 'REAL', 'POTATOES'), badge_bg=(20, 120, 70)),
    dict(key='cheese_pops', name1='CHEESE', name2='POPS', sub='BAKED CORN PUFFS', hero='cheese',
         base=(20, 60, 160), base2=(12, 40, 120), chev=((255, 190, 30), (220, 30, 60)),
         fringe=[(220, 30, 60), GOLD, (20, 150, 90), (250, 120, 30)], arch=(220, 30, 60), arch2=(255, 205, 50),
         leaf=(40, 170, 90), petals=[(220, 30, 60), (250, 120, 30), (240, 90, 160)], ring=WHITE,
         title=(255, 215, 60), disc=(200, 30, 60), badge=('BAKED', 'NOT FRIED'), badge_bg=(220, 30, 60), s1=100),
    dict(key='bbq_chips', name1='BARBECUE', name2='CHIPS', sub='FLAVOURED POTATO CHIPS', hero='masala', tint=(200, 70, 10),
         base=(235, 110, 20), base2=(190, 70, 10), chev=((30, 90, 200), (255, 220, 60)),
         fringe=[(30, 90, 200), (200, 20, 40), (20, 140, 80), GOLD], arch=(30, 90, 200), arch2=(200, 20, 40),
         leaf=(20, 140, 80), petals=[(200, 20, 40), (30, 90, 200), (240, 90, 160)], ring=(255, 230, 120),
         title=(255, 235, 120), disc=(20, 120, 70), badge=('MADE WITH', 'REAL', 'POTATOES'), badge_bg=(30, 90, 200), s1=86),
]

if __name__ == '__main__':
    import os; os.makedirs(OUT, exist_ok=True)
    mocks = []
    for p in PACKS:
        flat = panel(p)
        flat.save(OUT + f"ksf_truckart_{p['key']}_flat_front.png")
        mocks.append(pouch(flat, 0.5))
    # presentation board 1080x1350 (IG feed)
    W, H = 1080, 1350
    board = Image.new('RGB', (W, H), (20, 14, 30))
    bd = ImageDraw.Draw(board)
    for i in range(0, W + H, 60):
        bd.line((i, 0, i - H, H), fill=(32, 24, 46), width=18)
    bd.text((W // 2, 92), 'TRUCK ART EDITION', font=anton(96), fill=GOLD, anchor='mm', stroke_width=4, stroke_fill=(0, 0, 0))
    bd.text((W // 2, 178), 'رنگ بھی، کرنچ بھی!', font=uf(58), fill=WHITE, anchor='mm', direction='rtl', language='ur')
    # place 3 pouches (centre one larger, in front)
    side = [m.resize((int(m.width * 0.82), int(m.height * 0.82)), Image.LANCZOS) for m in (mocks[0], mocks[2])]
    board.paste(side[0], (10, 430), side[0])
    board.paste(side[1], (W - side[1].width - 10, 430), side[1])
    c = mocks[1]
    board.paste(c, ((W - c.width) // 2, 350), c)
    bd = ImageDraw.Draw(board)
    bd.text((W // 2, H - 70), 'CONCEPT  •  KSF FOODS  •  ksffood.com', font=bric(30, 700), fill=(220, 210, 230), anchor='mm')
    board.save(OUT + 'ksf_truckart_edition_board_1080x1350.jpg', quality=92)
    print('done')
