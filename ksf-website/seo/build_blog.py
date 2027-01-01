"""Build the KSF blog (English /blog/ and Urdu /ur/blog/) from article data in seo/articles.py.

Uses masala-chips.html and ur/masala-chips.html as layout templates, so header, footer,
analytics and asset versions always match the live site. Run from ksf-website/:
    python3 seo/build_blog.py
Then add new URLs to sitemap.xml (the script does this) and upload the changed files.
"""
import json, os, re, sys
sys.path.insert(0, os.path.dirname(__file__))
from articles import ARTICLES  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = "https://ksffood.com"
WA = "https://wa.me/923037473217"


def rd(p): return open(os.path.join(ROOT, p), encoding="utf-8").read()


def wr(p, s):
    full = os.path.join(ROOT, p)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    open(full, "w", encoding="utf-8").write(s)


def absolutize(html):
    """Make relative href/src links root-absolute so the page works inside /blog/."""
    return re.sub(r'(href|src|srcset)="(?!/|https?:|#|mailto:|tel:|data:)([^"]+)"', r'\1="/\2"', html)


def esc(s): return s.replace("&", "&amp;").replace('"', "&quot;")


def ld(o): return '<script type="application/ld+json">\n' + json.dumps(o, ensure_ascii=False, indent=1) + "\n</script>\n"


def page(lang, path, twin, title, desc, lds, main, og_type="article", out=None):
    tpl = rd("masala-chips.html" if lang == "en" else "ur/masala-chips.html")
    if lang == "en":
        tpl = absolutize(tpl)
    url = f"{SITE}/{path}"
    en_url, ur_url = (url, f"{SITE}/{twin}") if lang == "en" else (f"{SITE}/{twin}", url)
    head = (f'<title>{title}</title>\n<meta name="description" content="{esc(desc)}">\n'
            '<meta name="robots" content="index, follow, max-image-preview:large">\n'
            f'<link rel="canonical" href="{url}">\n'
            f'<link rel="alternate" hreflang="en-PK" href="{en_url}">\n<link rel="alternate" hreflang="ur-PK" href="{ur_url}">\n'
            f'<link rel="alternate" hreflang="x-default" href="{en_url}">\n')
    og = (f'<meta property="og:title" content="{esc(title)}">\n<meta property="og:description" content="{esc(desc)}">\n'
          f'<meta property="og:type" content="{og_type}">\n<meta property="og:url" content="{url}">\n')
    s = re.sub(r"<title>.*?<link rel=\"alternate\" hreflang=\"x-default\"[^>]*>\n", lambda m: head, tpl, count=1, flags=re.S)
    s = re.sub(r'<meta property="og:title".*?<meta property="og:url"[^>]*>\n', lambda m: og, s, count=1, flags=re.S)
    s = re.sub(r'<meta name="twitter:title"[^>]*>', f'<meta name="twitter:title" content="{esc(title)}">', s)
    s = re.sub(r'<meta name="twitter:description"[^>]*>', f'<meta name="twitter:description" content="{esc(desc)}">', s)
    s = re.sub(r'(<script type="application/ld\+json">.*?</script>\n)+', lambda m: "".join(ld(o) for o in lds), s, count=1, flags=re.S)
    s = re.sub(r'<main id="main">.*?</main>\n', lambda m: main, s, count=1, flags=re.S)
    # language switch points at the twin page
    other = "/" + twin
    s = re.sub(r'(<a class="lang-link" href=")[^"]*', lambda m: m.group(1) + other, s)
    s = re.sub(r'(<a href=")[^"]*(" lang="(?:ur|en)">(?:اردو|English)</a><a class="btn)', lambda m: m.group(1) + other + m.group(2), s)
    assert title in s and main[:40] in s, path
    wr(out or path, s)


def crumbs(lang, items):
    return {"@context": "https://schema.org", "@type": "BreadcrumbList",
            "itemListElement": [{"@type": "ListItem", "position": i + 1, "name": n, "item": u} for i, (n, u) in enumerate(items)]}


T = {
    "en": dict(home="Home", blog="Blog", eyebrow="KSF Blog", h1="Snack ideas &amp; <em>trade tips.</em>",
               lede="Snack ideas for Pakistani families, and practical guides for shopkeepers and distributors, from the KSF team in Lahore.",
               read="Read article", by="By the KSF team, Lahore", cta_h="Want KSF in your shop?", cta_b="Become a distributor",
               cta_p="Wholesale cartons, distributor pricing and trade samples from our Lahore factory.", wa="WhatsApp us",
               idx_title="KSF Blog | Snack Ideas & Distributor Guides, Pakistan",
               idx_desc="Lunch box and tea-time snack ideas for Pakistani families, plus guides for chips distributors and shopkeepers, from KSF Food Industries, Lahore.",
               pre=""),
    "ur": dict(home="ہوم", blog="بلاگ", eyebrow="KSF بلاگ", h1="اسنیک آئیڈیاز اور <em>کاروباری مشورے</em>",
               lede="پاکستانی فیملیز کے لیے اسنیک آئیڈیاز، اور دکانداروں اور ڈسٹری بیوٹرز کے لیے عملی رہنمائی، لاہور سے KSF ٹیم کی طرف سے۔",
               read="مضمون پڑھیں", by="KSF ٹیم، لاہور", cta_h="اپنی دکان پر KSF رکھنا چاہتے ہیں؟", cta_b="ڈسٹری بیوٹر بنیں",
               cta_p="ہول سیل کارٹن، ڈسٹری بیوٹر ریٹ اور ٹریڈ سیمپل ہماری لاہور فیکٹری سے۔", wa="واٹس ایپ کریں",
               idx_title="KSF بلاگ | اسنیک آئیڈیاز اور ڈسٹری بیوٹر گائیڈ، پاکستان",
               idx_desc="پاکستانی فیملیز کے لیے لنچ باکس اور چائے کے اسنیک آئیڈیاز، اور چپس ڈسٹری بیوٹرز اور دکانداروں کے لیے گائیڈ، KSF فوڈ انڈسٹریز لاہور۔",
               pre="ur/"),
}
ARROW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>'


def cta(L):
    pre = "/" + L["pre"]
    return (f'<section style="padding-bottom:clamp(90px,12vw,160px)">\n  <div class="wrap">\n    <div class="cta-band reveal">\n'
            f'      <h2>{L["cta_h"]}</h2>\n      <p>{L["cta_p"]}</p>\n'
            f'      <div class="actions"><a class="btn btn-dark" href="{pre}distributors.html">{L["cta_b"]} {ARROW}</a>'
            f'<a class="btn btn-ghost" href="{WA}" target="_blank" rel="noopener">{L["wa"]}</a></div>\n    </div>\n  </div>\n</section>\n')


def home_block(arts):
    """Write a 'From our blog' block of the latest 3 articles into the EN and UR home pages."""
    import re
    for lang, f, eyebrow, h2, allt in (
            ("en", "index.html", "From our blog", "Snack ideas &amp; <em>guides.</em>", "All articles &rarr;"),
            ("ur", "ur/index.html", "ہمارا بلاگ", "اسنیک آئیڈیاز اور <em>گائیڈز</em>", "تمام مضامین &larr;")):
        pre = T[lang]["pre"]
        cards = "\n".join(
            f'      <a class="p-card post-card reveal" href="/{pre}blog/{a["slug"]}.html"><span class="num">{a[lang]["kicker"]}</span>'
            f'<h3>{a[lang]["title"]}</h3><p>{a[lang]["desc"]}</p><span class="read">{T[lang]["read"]} {ARROW}</span></a>' for a in arts[:3])
        block = (f'<!-- blog:start -->\n<section class="pad" style="padding-top:0" id="blog">\n  <div class="wrap">\n    <div class="section-head split">\n'
                 f'      <div class="reveal"><span class="eyebrow">{eyebrow}</span><h2 class="section-title">{h2}</h2></div>\n'
                 f'      <p class="lede reveal d1"><a href="/{pre}blog/" style="color:var(--gold)">{allt}</a></p>\n    </div>\n'
                 f'    <div class="partner post-list">\n{cards}\n    </div>\n  </div>\n</section>\n<!-- blog:end -->\n')
        h = rd(f)
        if "<!-- blog:start -->" in h:
            h = re.sub(r"<!-- blog:start -->.*?<!-- blog:end -->\n", lambda m: block, h, flags=re.S)
        else:
            anchor = '<section class="pad" style="padding-top:0" id="trade">' if lang == "en" else '<section class="pad" id="trade">'
            assert h.count(anchor) == 1, f
            h = h.replace(anchor, block + anchor)
        wr(f, h)


def build():
    urls = []
    arts = sorted(ARTICLES, key=lambda a: a["date"], reverse=True)
    for lang in ("en", "ur"):
        L = T[lang]
        pre = L["pre"]
        other_pre = T["ur" if lang == "en" else "en"]["pre"]
        blog_url = f"{SITE}/{pre}blog/"
        for a in arts:
            A = a[lang]
            path = f"{pre}blog/{a['slug']}.html"
            twin = f"{other_pre}blog/{a['slug']}.html"
            url = f"{SITE}/{path}"
            posting = {"@context": "https://schema.org", "@type": "BlogPosting", "headline": A["title"], "description": A["desc"],
                       "inLanguage": "en-PK" if lang == "en" else "ur-PK", "datePublished": a["date"], "dateModified": a["date"],
                       "mainEntityOfPage": url, "image": f"{SITE}/assets/ksf-collection-msg.jpg",
                       "author": {"@type": "Organization", "name": "KSF Food Industries", "url": SITE + "/"},
                       "publisher": {"@type": "Organization", "name": "KSF Food Industries", "logo": {"@type": "ImageObject", "url": f"{SITE}/assets/favicon.png"}},
                       "about": a.get("about", "Snacks in Pakistan")}
            lds = [crumbs(lang, [(L["home"], f"{SITE}/{pre}"), (L["blog"], blog_url), (A["title"], url)]), posting]
            main = (f'<main id="main">\n<section class="page-hero">\n  <div class="wrap">\n'
                    f'    <nav class="crumbs" aria-label="Breadcrumb"><a href="/{pre}">{L["home"]}</a> / <a href="/{pre}blog/">{L["blog"]}</a></nav>\n'
                    f'    <span class="eyebrow">{A["kicker"]}</span>\n    <h1 class="article-h1">{A["title"]}</h1>\n'
                    f'    <p class="lede">{A["desc"]}</p>\n    <p class="article-meta">{L["by"]} · <time datetime="{a["date"]}">{a["date"]}</time></p>\n'
                    f'  </div>\n</section>\n<section class="pad" style="padding-top:0">\n  <div class="wrap">\n    <article class="article-body">\n{A["body"]}\n    </article>\n  </div>\n</section>\n'
                    + cta(L) + "</main>\n")
            page(lang, path, twin, A["title"] + (" | KSF" if len(A["title"]) <= 59 else ""), A["desc"], lds, main)
            urls.append((path, twin, lang))
        # index
        cards = "\n".join(
            f'      <a class="p-card post-card reveal" href="/{pre}blog/{a["slug"]}.html"><span class="num">{a[lang]["kicker"]}</span>'
            f'<h3>{a[lang]["title"]}</h3><p>{a[lang]["desc"]}</p><span class="read">{L["read"]} {ARROW}</span></a>' for a in arts)
        main = (f'<main id="main">\n<section class="page-hero">\n  <div class="wrap">\n    <span class="eyebrow">{L["eyebrow"]}</span>\n'
                f'    <h1>{L["h1"]}</h1>\n    <p class="lede">{L["lede"]}</p>\n  </div>\n</section>\n'
                f'<section class="pad" style="padding-top:0">\n  <div class="wrap">\n    <div class="partner post-list">\n{cards}\n    </div>\n  </div>\n</section>\n'
                + cta(L) + "</main>\n")
        lds = [crumbs(lang, [(L["home"], f"{SITE}/{pre}"), (L["blog"], blog_url)]),
               {"@context": "https://schema.org", "@type": "Blog", "name": L["idx_title"], "url": blog_url,
                "inLanguage": "en-PK" if lang == "en" else "ur-PK", "publisher": {"@id": f"{SITE}/#organization"}}]
        page(lang, f"{pre}blog/", f"{other_pre}blog/", L["idx_title"], L["idx_desc"], lds, main, og_type="website", out=f"{pre}blog/index.html")
        urls.append((f"{pre}blog/", f"{other_pre}blog/", lang))
    # sitemap
    sm = rd("sitemap.xml")
    add = ""
    for path, twin, lang in urls:
        loc = f"{SITE}/{path}"
        if f"<loc>{loc}</loc>" in sm:
            continue
        en, ur = (path, twin) if lang == "en" else (twin, path)
        add += (f'  <url><loc>{loc}</loc><lastmod>{max(a["date"] for a in ARTICLES)}</lastmod><priority>0.6</priority>'
                f'<xhtml:link rel="alternate" hreflang="en-PK" href="{SITE}/{en}"/><xhtml:link rel="alternate" hreflang="ur-PK" href="{SITE}/{ur}"/>'
                f'<xhtml:link rel="alternate" hreflang="x-default" href="{SITE}/{en}"/></url>\n')
    wr("sitemap.xml", sm.replace("</urlset>", add + "</urlset>"))
    home_block(arts)
    print("built", len(urls), "pages + home blog block")


if __name__ == "__main__":
    build()
