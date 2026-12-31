#!/usr/bin/env node
/*
 * Builds static, crawlable pages so search engines see real content
 * without running JavaScript:
 *   products/<id>.html  one page per product (from product.html)
 *   shop/<cat>.html     one page per category (from shop.html)
 *   shop.html           all products pre-rendered in place
 *   sitemap.xml         every indexable page
 * The pages still load the same scripts, so shade pickers, the bag and
 * checkout work as before. Run after editing products, prices or config:
 *   node tools/build-pages.js && node tools/build-catalog.js
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const COPY = require("./seo-copy.js");

const ORIGIN = "https://silkara.baatsllc.com";
const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const write = (f, s) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s); };

/* ---- load the store's own data and helpers ---- */
const ctx = { window: {}, document: { addEventListener() {}, querySelectorAll: () => [] }, location: { search: "", pathname: "/" }, URLSearchParams };
ctx.window.window = ctx.window;
vm.createContext(ctx);
for (const f of ["assets/js/config.js", "assets/js/products.js", "assets/js/store.js"]) {
  vm.runInContext(read(f), ctx, { filename: f });
}
// store.js reads globals like `window.PRODUCTS`; expose them on the context too
const W = ctx.window;
const S = W.STORE, PRODUCTS = W.PRODUCTS, CATEGORIES = W.CATEGORIES, St = W.Store;
const { esc, money, art, card, catName, minPrice, productUrl, catUrl } = St;

const today = new Date().toISOString().slice(0, 10);
const clip = (s, n) => (s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…");
/* product pictures rendered by tools/render-images.js */
const imageFor = (p) => p.image ? `${ORIGIN}/${p.image}` : (fs.existsSync(path.join(root, `assets/img/products/${p.id}.jpg`)) ? `${ORIGIN}/assets/img/products/${p.id}.jpg` : null);
const SHIPPING = {
  "@type": "OfferShippingDetails",
  shippingRate: { "@type": "MonetaryAmount", value: S.shipping.standard.price, currency: S.currency },
  shippingDestination: { "@type": "DefinedRegion", addressCountry: "AE" },
  deliveryTime: { "@type": "ShippingDeliveryTime",
    handlingTime: { "@type": "QuantitativeValue", minValue: 0, maxValue: 1, unitCode: "DAY" },
    transitTime: { "@type": "QuantitativeValue", minValue: 2, maxValue: 4, unitCode: "DAY" } }
};
const RETURNS = {
  "@type": "MerchantReturnPolicy", applicableCountry: "AE",
  returnPolicyCategory: "https://schema.org/MerchantReturnFiniteReturnWindow", merchantReturnDays: 14,
  returnMethod: "https://schema.org/ReturnByMail"
};
const jsonld = (o) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, "\\u003c")}</script>`;

function head({ title, desc, url, type, ld, image }) {
  return [
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(desc)}">`,
    `<link rel="canonical" href="${url}">`,
    `<meta property="og:site_name" content="Silkara">`,
    `<meta property="og:type" content="${type}">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(desc)}">`,
    `<meta property="og:url" content="${url}">`,
    ...(image ? [`<meta property="og:image" content="${image}">`] : []),
    ...ld.map(jsonld)
  ].join("\n");
}

/* Swap the template's <title> + description (and any robots/canonical) for page-specific tags */
function setHead(html, tags, pageVar) {
  html = html.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n<base href="/">');
  html = html.replace(/<title>[\s\S]*?<\/head>/, `${tags}\n<script>${pageVar}</script>\n</head>`);
  return html;
}

const crumbs = (items) => ({
  "@context": "https://schema.org", "@type": "BreadcrumbList",
  itemListElement: items.map(([name, url], i) => ({ "@type": "ListItem", position: i + 1, name, item: url }))
});

/* ---------------- product pages ---------------- */
const productTpl = read("product.html");
/* start clean, so pages of products taken off the site do not linger */
for (const d of ["products", "shop"]) fs.rmSync(path.join(root, d), { recursive: true, force: true });
/* any removed or mistyped address shows the "Product not found" page */
write("404.html", productTpl.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n<base href="/">').replace("<title>Product | Silkara</title>", "<title>Page not found | Silkara</title>"));
for (const p of PRODUCTS) {
  const url = `${ORIGIN}/${productUrl(p.id)}`;
  const from = minPrice(p);
  const cat = catName(p.cat);
  const plain = p.name.length > 34 ? `${p.name} | Silkara` : `${p.name} | Silkara UAE`;
  const copy = COPY.products[p.id] || (p.soon && { title: plain, about: [p.desc] });
  if (!copy) throw new Error(`no search copy for ${p.id} in tools/seo-copy.js`);
  const tail = p.soon ? " Coming soon to Silkara." : ` From ${money(from)}, delivered across the UAE.`;
  const desc = clip(copy.about[0], 160 - tail.length) + tail;
  const image = imageFor(p);
  const ld = [{
    "@context": "https://schema.org", "@type": "Product",
    name: p.name, description: p.desc, category: cat, sku: p.id,
    brand: { "@type": "Brand", name: "Silkara" }, url, ...(image ? { image } : {}),
    /* no offer until the product has a price and is on sale */
    ...(p.soon ? {} : { offers: { "@type": "Offer", priceCurrency: S.currency, price: from, availability: "https://schema.org/InStock", url, itemCondition: "https://schema.org/NewCondition",
      seller: { "@type": "Organization", name: "Silkara" }, shippingDetails: SHIPPING, hasMerchantReturnPolicy: RETURNS } })
  }, crumbs([["Home", `${ORIGIN}/`], ["Shop", `${ORIGIN}/shop.html`], [cat, `${ORIGIN}/${catUrl(p.cat)}`], [p.name, url]])];

  const variant = p.variants ? p.variants[0] : "";
  const shade = p.shades ? p.shades[0].name : "";
  const body = `
    <nav class="crumbs" aria-label="Breadcrumb"><a href="./">Home</a> / <a href="shop.html">Shop</a> / <a href="${catUrl(p.cat)}">${esc(cat)}</a> / ${esc(p.name)}</nav>
    <div class="pdp">
      <div class="pdp-media${p.image ? " has-photo" : ""}" id="pdp-art">${art(p, shade)}</div>
      <div>
        <p class="eyebrow">${esc(cat)}${p.badge ? " · " + esc(p.badge) : ""}</p>
        <h1>${esc(p.name)}</h1>
        <p class="muted">${esc(p.tagline)}</p>
        <span class="price" id="pdp-price">${p.soon ? "Coming soon" : money(St.priceFor(p, variant))}</span>
        <p>${esc(p.desc)}</p>
        ${p.variants ? `<div class="opt-label">${esc(p.variantLabel || "Option")}: <span id="v-name">${esc(variant)}</span></div>
          <div class="chips">${p.variants.map((v) => `<span class="chip">${esc(v)}</span>`).join("")}</div>` : ""}
        ${p.shades ? `<div class="opt-label">${esc(p.shadeLabel || "Shade")}: <span id="s-name">${esc(shade)}</span></div>
          <div class="swatches">${p.shades.map((s) => p.image ? `<span class="chip">${esc(s.name)}</span>` : `<span class="swatch" style="background:${s.hex}" title="${esc(s.name)}"></span>`).join("")}</div>
          ${p.image ? "" : `<p class="muted small">Shades: ${p.shades.map((s) => esc(s.name)).join(", ")}.</p>`}` : ""}
        <div class="perks">
          ${p.soon ? "" : `<span>✓ Free standard delivery over ${money(S.freeShippingOver)}</span>`}
          <span>✓ Cruelty-free · never tested on animals</span>
          ${p.soon ? "" : "<span>✓ 14-day returns on unopened items</span>"}
        </div>
      </div>
    </div>`;
  const related = PRODUCTS.filter((x) => x.cat === p.cat && x.id !== p.id).concat(PRODUCTS.filter((x) => x.cat !== p.cat && x.badge)).slice(0, 4);

  let html = setHead(productTpl, head({ title: copy.title, desc, url, type: "product", ld, image }), `window.PAGE_PRODUCT=${JSON.stringify(p.id)}`);
  if (COPY.products[p.id]) html = html.replace('<section class="section" style="padding-top:0">', `<section class="container seo-copy" aria-labelledby="about-h"><h2 id="about-h">About ${esc(p.name)}</h2>${copy.about.map((t) => `<p>${esc(t)}</p>`).join("")}${p.soon ? "" : `<p>${esc(COPY.delivery)}</p>`}</section>\n<section class="section" style="padding-top:0">`);
  html = html.replace('<main class="container" id="pdp-root"></main>', `<main class="container" id="pdp-root">${body}</main>`);
  html = html.replace('<div class="grid" id="related"></div>', `<div class="grid" id="related">${related.map(card).join("")}</div>`);
  if (!html.includes(`<h1>${esc(p.name)}</h1>`) || html.includes('name="robots"')) throw new Error(`product page ${p.id} did not build`);
  write(productUrl(p.id), html);
}

/* ---------------- shop + category pages ---------------- */
const shopTpl = read("shop.html");
const fill = (html, name, inner) => html.replace(new RegExp(`<!--prerender:${name}-->[\\s\\S]*?<!--/prerender:${name}-->`), () => `<!--prerender:${name}-->${inner}<!--/prerender:${name}-->`);
const filters = (cat) =>
  `<a href="shop.html" class="${!cat ? "active" : ""}">All products <span>${PRODUCTS.length}</span></a>` +
  CATEGORIES.map((c) => `<a href="${catUrl(c.id)}" class="${cat === c.id ? "active" : ""}">${esc(c.name)} <span>${PRODUCTS.filter((p) => p.cat === c.id).length}</span></a>`).join("");
const itemList = (list) => ({
  "@context": "https://schema.org", "@type": "ItemList",
  itemListElement: list.map((p, i) => ({ "@type": "ListItem", position: i + 1, url: `${ORIGIN}/${productUrl(p.id)}`, name: p.name }))
});

// shop.html: all products, grouped by category, rendered into the file itself
let shop = fill(shopTpl, "filters", filters(null));
shop = fill(shop, "results", CATEGORIES.map((c) => {
  const items = PRODUCTS.filter((p) => p.cat === c.id);
  return `<div class="subcat" id="${c.id}"><div class="section-head"><h2>${esc(c.name)}</h2><a class="link-arrow" href="${catUrl(c.id)}">View all</a></div><div class="grid">${items.map(card).join("")}</div></div>`;
}).join(""));
write("shop.html", shop);

for (const c of CATEGORIES) {
  const inCat = PRODUCTS.filter((p) => p.cat === c.id);
  const url = `${ORIGIN}/${catUrl(c.id)}`;
  const cc = COPY.categories[c.id];
  if (!cc) throw new Error(`no search copy for category ${c.id} in tools/seo-copy.js`);
  const lowest = Math.min(...inCat.map(minPrice));
  const tail = lowest === Infinity ? " Coming soon to Silkara." : ` From ${money(lowest)}, delivered across the UAE.`;
  const desc = clip(cc.intro, 160 - tail.length) + tail;
  const ld = [crumbs([["Home", `${ORIGIN}/`], ["Shop", `${ORIGIN}/shop.html`], [c.name, url]]), itemList(inCat)];
  let html = setHead(shopTpl, head({ title: cc.title, desc, url, type: "website", ld }), `window.PAGE_CAT=${JSON.stringify(c.id)}`);
  html = html.replace('<h1 id="shop-title">Shop All</h1>', `<h1 id="shop-title">${esc(c.name)}</h1>`);
  html = html.replace(/<p id="shop-blurb">[^<]*<\/p>/, `<p id="shop-blurb">${esc(c.blurb)}</p>`);
  html = fill(html, "filters", filters(c.id));
  html = html.replace("</main>", `<section class="container seo-copy"><p>${esc(cc.intro)}</p>${lowest === Infinity ? "" : `<p>${esc(COPY.delivery)}</p>`}</section>\n</main>`);
  html = fill(html, "results", `<div class="grid">${inCat.map(card).join("")}</div>`);
  html = html.replace('<span class="muted small" id="result-count"></span>', `<span class="muted small" id="result-count">${inCat.length} products</span>`);
  if (!html.includes(`<h1 id="shop-title">${esc(c.name)}</h1>`)) throw new Error(`category page ${c.id} did not build`);
  write(catUrl(c.id), html);
}

/* ---------------- sitemap ---------------- */
const urls = ["", "shop.html", ...CATEGORIES.map((c) => catUrl(c.id)), ...PRODUCTS.map((p) => productUrl(p.id))];
write("sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${ORIGIN}/${u}</loc><lastmod>${today}</lastmod></url>`).join("\n")}
</urlset>
`);
console.log(`built ${PRODUCTS.length} product pages, ${CATEGORIES.length} category pages, shop.html and sitemap.xml (${urls.length} URLs)`);
