import sys, math
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageChops

W, H = 1080, 1350
D = '/tmp/claude-0/w/'
NAST = D + 'fonts/NotoNastaliqUrdu%5Bwght%5D.ttf'
ANTON = D + 'fonts/Anton-Regular.ttf'
RAQM = ImageFont.Layout.RAQM
GOLD = (255, 184, 28); GOLD2 = (255, 212, 102); CREAM = (255, 247, 232)
LEAF = (63, 163, 77); CHILI = (229, 50, 45)

def uf(size, wght=700):
    f = ImageFont.truetype(NAST, size, layout_engine=RAQM)
    try: f.set_variation_by_axes([wght])
    except Exception: pass
    return f

def urdu(draw, xy, text, font, fill, anchor='mm', stroke=0, sfill=None):
    draw.text(xy, text, font=font, fill=fill, anchor=anchor, direction='rtl',
              language='ur', stroke_width=stroke, stroke_fill=sfill)

def fit(text, maxw, start, wght=700):
    s = start
    while s > 30:
        f = uf(s, wght)
        if f.getlength(text, direction='rtl', language='ur') <= maxw: return f
        s -= 4
    return uf(s, wght)

collection = Image.open(D + 'site/ksf-website/assets/ksf-collection.jpg').convert('RGB')
logo = Image.open(D + 'site/ksf-website/assets/ksf-logo.webp').convert('RGBA')
PACKS = [(5,285,212,812),(198,248,520,852),(522,288,716,792),(736,283,914,812),(914,248,1196,852),(1206,283,1396,808)]

def bg(c1, c2):
    im = Image.new('RGB', (W, H), c2)
    px = Image.radial_gradient('L').resize((W*2, H*2)).crop((W//2, H//2 - 250, W//2 + W, H//2 - 250 + H))
    top = Image.new('RGB', (W, H), c1)
    im = Image.composite(im, top, px)
    # light rays
    rays = Image.new('L', (W, H), 0); rd = ImageDraw.Draw(rays)
    cx, cy = W//2, 560
    for i in range(24):
        a = i * math.pi * 2 / 24
        a2 = a + 0.07
        rd.polygon([(cx, cy), (cx + 2000*math.cos(a), cy + 2000*math.sin(a)), (cx + 2000*math.cos(a2), cy + 2000*math.sin(a2))], fill=22)
    rays = rays.filter(ImageFilter.GaussianBlur(6))
    im = Image.composite(Image.new('RGB', (W, H), GOLD), im, rays)
    return im

def feather(img, pad=0.12):
    w, h = img.size
    m = Image.new('L', (w, h), 0); px = m.load()
    fx, fy = max(1, int(w*pad)), max(1, int(h*0.07))
    for x in range(w):
        ax = min(1, x/fx, (w-1-x)/fx)
        for y in range(h):
            px[x, y] = int(255*min(ax, 1, y/fy, (h-1-y)/fy))
    img = img.convert('RGBA'); img.putalpha(m); return img

def pack_img(idx, height):
    if idx == 'all':
        p = collection.crop((0, 235, 1402, 865))
    elif idx == 'chips':
        p = collection.crop((0, 245, 722, 860))
    else:
        p = collection.crop(PACKS[idx])
    r = height / p.height
    p = p.resize((int(p.width*r), height), Image.LANCZOS)
    return feather(p, 0.04 if idx in ('all', 'chips') else 0.07)

def glow(im, box, color, blur=60, alpha=140):
    g = Image.new('L', (W, H), 0); ImageDraw.Draw(g).ellipse(box, fill=alpha)
    g = g.filter(ImageFilter.GaussianBlur(blur))
    return Image.composite(Image.new('RGB', (W, H), color), im, g)

def check_badge(draw, cx, cy, r, col):
    draw.ellipse((cx-r, cy-r, cx+r, cy+r), fill=col)
    draw.line([(cx-r*0.45, cy+r*0.02), (cx-r*0.1, cy+r*0.38), (cx+r*0.5, cy-r*0.35)], fill=CREAM, width=max(3, int(r*0.22)), joint='curve')

def make(spec, out):
    im = bg(spec['c1'], spec['c2'])
    im = glow(im, (140, 620, 940, 1150), spec['glow'], 90, 120)
    d = ImageDraw.Draw(im)
    # logo
    lg = logo.resize((250, int(250*logo.height/logo.width)), Image.LANCZOS)
    im.paste(lg, ((W - lg.width)//2, 26), lg)
    d = ImageDraw.Draw(im)
    # tag pill
    tag = spec['tag']; tf = uf(34, 600)
    tw = tf.getlength(tag, direction='rtl', language='ur')
    py = 262
    d.rounded_rectangle(((W-tw)/2-34, py, (W+tw)/2+34, py+66), radius=33, fill=spec['pill'])
    urdu(d, (W/2, py+30), tag, tf, (20, 13, 8))
    # headline
    hf = fit(spec['head'], 960, 100)
    urdu(d, (W/2, 420), spec['head'], hf, spec.get('headcol', GOLD), stroke=4, sfill=(30, 15, 5))
    sf = fit(spec['sub'], 940, 46, 500)
    urdu(d, (W/2, 545), spec['sub'], sf, CREAM)
    # pack
    ph = spec.get('ph', 495)
    p = pack_img(spec['pack'], ph)
    if p.width > W + 40:
        r = (W + 40) / p.width; p = p.resize((W + 40, int(p.height*r)), Image.LANCZOS)
    py0 = 1100 - p.height
    # shadow
    sh = Image.new('L', (W, H), 0); ImageDraw.Draw(sh).ellipse((W/2 - p.width*0.38, 1065, W/2 + p.width*0.38, 1115), fill=170)
    sh = sh.filter(ImageFilter.GaussianBlur(18))
    im = Image.composite(Image.new('RGB', (W, H), (0, 0, 0)), im, sh)
    im.paste(p, ((W - p.width)//2, py0), p)
    d = ImageDraw.Draw(im)
    # badges row
    by = 1170
    d.rounded_rectangle((40, by-52, W-40, by+52), radius=52, fill=(18, 13, 8), outline=GOLD, width=2)
    bf = uf(30, 600)
    items = spec['badges']
    seg = (W - 80) / len(items)
    for i, t in enumerate(items):
        cx = W - 40 - seg*(i + 0.5)  # right-to-left order
        tw = bf.getlength(t, direction='rtl', language='ur')
        tot = tw + 44
        x_right = cx + tot/2
        check_badge(d, x_right - 17, by, 17, LEAF)
        urdu(d, (x_right - 44, by - 4), t, bf, CREAM, anchor='rm')
    # footer
    ff = uf(30, 500)
    urdu(d, (W/2, 1272), 'کے ایس ایف فوڈ انڈسٹریز  ·  لاہور، پاکستان', ff, GOLD2)
    af = ImageFont.truetype(ANTON, 26)
    d.text((W/2, 1322), 'CRUNCH YOU CAN TRUST', font=af, fill=(185, 168, 143), anchor='mm')
    im.save(out, quality=93)

RED = dict(c1=(120, 14, 10), c2=(25, 6, 4), glow=(229, 50, 45), pill=GOLD)
NAVY = dict(c1=(12, 40, 110), c2=(4, 10, 30), glow=(40, 110, 230), pill=GOLD)
GREEN = dict(c1=(26, 100, 40), c2=(5, 22, 10), glow=(63, 163, 77), pill=GOLD2)
B3 = ['مصنوعی رنگ نہیں', 'پریزرویٹو نہیں', 'سو فیصد ویجیٹیرین']

SPECS = [
 ('01_mon_natural', dict(GREEN, tag='قدرت کا تحفہ', head='قدرتی اجزاء، خالص ذائقہ',
   sub='کھیت کے اصلی آلو سے بنے کرارے چپس', pack='chips', ph=480, badges=['قدرتی اجزاء'] + B3[:2])),
 ('02_tue_kids_safe', dict(NAVY, tag='بچوں کی پسند', head='بچوں کے لیے محفوظ',
   sub='امی ابو بے فکر، بچے خوش', pack=4, badges=B3)),
 ('03_wed_no_harm', dict(RED, tag='بے فکر ذائقہ', head='کوئی نقصان دہ چیز نہیں',
   sub='نہ مصنوعی رنگ، نہ پریزرویٹو — صرف اصلی ذائقہ', pack=1, badges=B3)),
 ('04_thu_health', dict(GREEN, tag='صحت کا خیال', head='بیکڈ، فرائی نہیں!',
   sub='ذائقہ بھی، صحت کا خیال بھی', pack=3, badges=['بیکڈ، فرائی نہیں'] + B3[:2])),
 ('05_fri_real_potato', dict(RED, tag='جمعہ مبارک', head='اصلی آلو، اصلی کرنچ',
   sub='خاندان کے ساتھ مزیدار لمحے', pack=2, badges=['اصلی آلو'] + B3[:2])),
 ('06_sat_veg', dict(RED, tag='ویک اینڈ اسپیشل', head='خالص ویجیٹیرین ذائقہ',
   sub='صاف ستھرا، خالص اور محفوظ ناشتہ', pack=5, badges=B3)),
 ('07_sun_family', dict(NAVY, tag='پوری فیملی کا انتخاب', head='صحت، حفاظت اور ذائقہ',
   sub='بچوں سے بڑوں تک، سب کا بھروسہ', pack='all', ph=470, badges=B3)),
]

if __name__ == '__main__':
    import os
    out = sys.argv[1]; os.makedirs(out, exist_ok=True)
    for name, s in SPECS:
        make(s, f'{out}/ksf_daily_cover_{name}.jpg'); print(name)
