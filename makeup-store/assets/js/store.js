/* =========================================================
   Shared store logic: cart, header/footer, product art, helpers
   ========================================================= */
(function () {
  const S = window.STORE;
  const CART_KEY = "silkara_cart_v1";

  /* ---------- helpers ---------- */
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (n) => new Intl.NumberFormat(S.locale, { style: "currency", currency: S.currency, minimumFractionDigits: 2 }).format(n);
  const qs = (k) => new URLSearchParams(location.search).get(k);
  const byId = (id) => window.PRODUCTS.find((p) => p.id === id);
  const catName = (id) => (window.CATEGORIES.find((c) => c.id === id) || {}).name || "";
  const priceFor = (p, variant) => (p.variantPrices && variant && p.variantPrices[variant]) || p.price;
  /* `soon: true` marks a product that is shown but has no price and can't be bought yet */
  const minPrice = (p) => (p.soon ? Infinity : Math.min(p.price, ...Object.values(p.variantPrices || {})));
  const priceLabel = (p) => (p.soon ? "Coming soon" : (p.variantPrices ? "From " : "") + money(minPrice(p)));
  /* static, crawlable page addresses (built by tools/build-pages.js) */
  const productUrl = (id) => `products/${encodeURIComponent(id)}.html`;
  const catUrl = (id) => `shop/${encodeURIComponent(id)}.html`;

  /* ---------- cart ---------- */
  const Cart = {
    items() { try { return JSON.parse(localStorage.getItem(CART_KEY)) || []; } catch (e) { return []; } },
    save(items) { localStorage.setItem(CART_KEY, JSON.stringify(items)); updateBadge(); },
    add(id, variant, shade, qty) {
      const items = Cart.items();
      const key = [id, variant || "", shade || ""].join("|");
      const found = items.find((i) => i.key === key);
      if (found) found.qty = Math.min(20, found.qty + qty); else items.push({ key, id, variant: variant || "", shade: shade || "", qty });
      Cart.save(items);
    },
    setQty(key, qty) {
      let items = Cart.items();
      items = qty <= 0 ? items.filter((i) => i.key !== key) : items.map((i) => (i.key === key ? { ...i, qty: Math.min(20, qty) } : i));
      Cart.save(items);
    },
    remove(key) { Cart.save(Cart.items().filter((i) => i.key !== key)); },
    clear() { Cart.save([]); },
    count() { return Cart.lines().reduce((n, i) => n + i.qty, 0); },
    lines() {
      return Cart.items().map((i) => {
        const p = byId(i.id);
        if (!p || p.soon) return null;
        const unit = priceFor(p, i.variant);
        return { ...i, product: p, unit, total: unit * i.qty };
      }).filter(Boolean);
    },
    subtotal() { return Cart.lines().reduce((s, l) => s + l.total, 0); }
  };

  /* promo code is remembered between cart and checkout */
  const PROMO_KEY = "silkara_promo_v1";
  const Promo = {
    get() { return localStorage.getItem(PROMO_KEY) || ""; },
    set(code) { code ? localStorage.setItem(PROMO_KEY, code) : localStorage.removeItem(PROMO_KEY); },
    rate(code) { return S.promoCodes[(code || "").toUpperCase()] || 0; }
  };

  function totals(method) {
    const subtotal = Cart.subtotal();
    const code = Promo.get();
    const discount = Math.round(subtotal * Promo.rate(code) * 100) / 100;
    const after = subtotal - discount;
    const m = S.shipping[method || "standard"];
    let shipping = subtotal === 0 ? 0 : m.price;
    if (method !== "express" && after >= S.freeShippingOver) shipping = 0;
    const total = after + shipping;
    const vat = total - total / (1 + S.vatRate);
    return { subtotal, code, discount, shipping, total, vat };
  }

  function updateBadge() {
    document.querySelectorAll("[data-cart-count]").forEach((el) => {
      const n = Cart.count();
      el.textContent = n;
      el.hidden = n === 0;
    });
  }

  /* ---------- product art (inline SVG illustrations) ---------- */
  function shadeHex(p, shadeName) {
    if (p.shades && shadeName) { const s = p.shades.find((x) => x.name === shadeName); if (s) return s.hex; }
    return p.color;
  }
  function photo(p, shadeName) {
    const s = shadeName && (p.shades || []).find((x) => x.name === shadeName);
    return (s && s.image) || p.image;
  }
  function art(p, shadeName) {
    if (p.image) return `<img class="photo" src="${esc(photo(p, shadeName))}" alt="${esc(p.name)}${shadeName ? " in " + esc(shadeName) : ""}" loading="lazy" decoding="async" width="800" height="800">`;
    const c = shadeHex(p, shadeName);
    const gold = "#c9a25a", dark = "#1d1a1a", glass = "rgba(255,255,255,.55)";
    const shapes = {
      bottle: `<rect x="70" y="40" width="60" height="26" rx="4" fill="${gold}"/><rect x="62" y="66" width="76" height="130" rx="14" fill="${c}"/><rect x="62" y="66" width="76" height="130" rx="14" fill="url(#sheen)"/><rect x="80" y="118" width="40" height="30" rx="2" fill="${glass}"/>`,
      spray: `<rect x="88" y="28" width="24" height="16" rx="3" fill="${gold}"/><rect x="80" y="44" width="40" height="22" rx="4" fill="${gold}"/><rect x="66" y="66" width="68" height="134" rx="30" fill="${c}"/><rect x="66" y="66" width="68" height="134" rx="30" fill="url(#sheen)"/><rect x="82" y="122" width="36" height="34" rx="2" fill="${glass}"/>`,
      tube: `<path d="M70 40 h60 l-6 120 h-48 z" fill="${c}"/><path d="M70 40 h60 l-6 120 h-48 z" fill="url(#sheen)"/><rect x="74" y="160" width="52" height="40" rx="4" fill="${gold}"/><rect x="66" y="34" width="68" height="10" rx="2" fill="#e8ddd6"/>`,
      stick: `<rect x="80" y="40" width="40" height="40" rx="18" fill="${c}"/><rect x="74" y="74" width="52" height="40" rx="4" fill="${gold}"/><rect x="74" y="112" width="52" height="88" rx="6" fill="${dark}"/>`,
      wand: `<rect x="90" y="30" width="20" height="80" rx="8" fill="${gold}"/><rect x="78" y="106" width="44" height="96" rx="10" fill="${c}"/><rect x="78" y="106" width="44" height="96" rx="10" fill="url(#sheen)"/>`,
      jar: `<rect x="50" y="78" width="100" height="30" rx="6" fill="${gold}"/><rect x="54" y="106" width="92" height="70" rx="12" fill="${c}"/><rect x="54" y="106" width="92" height="70" rx="12" fill="url(#sheen)"/>`,
      compact: `<ellipse cx="100" cy="150" rx="70" ry="22" fill="${dark}"/><rect x="30" y="128" width="140" height="22" fill="${dark}"/><ellipse cx="100" cy="128" rx="70" ry="22" fill="${gold}"/><ellipse cx="100" cy="126" rx="56" ry="16" fill="${c}"/><ellipse cx="88" cy="122" rx="22" ry="6" fill="rgba(255,255,255,.35)"/><ellipse cx="100" cy="70" rx="70" ry="22" fill="${dark}"/><ellipse cx="100" cy="70" rx="30" ry="9" fill="none" stroke="${gold}" stroke-width="2"/>`,
      palette: `<rect x="30" y="60" width="140" height="110" rx="10" fill="${dark}"/>` +
        ["#e8cdb9", c, "#6c3a52", "#c9a25a", "#a8703f", "#28304a"].map((h, i) => `<rect x="${44 + (i % 3) * 40}" y="${74 + Math.floor(i / 3) * 44}" width="32" height="34" rx="4" fill="${h}"/>`).join(""),
      pencil: `<rect x="92" y="20" width="16" height="150" rx="3" fill="${dark}"/><rect x="92" y="150" width="16" height="12" fill="${gold}"/><polygon points="92,170 108,170 100,200" fill="#e7c9a3"/><polygon points="96,186 104,186 100,200" fill="${c}"/>`,
      mascara: `<rect x="88" y="24" width="24" height="70" rx="6" fill="${gold}"/><rect x="84" y="92" width="32" height="110" rx="10" fill="${dark}"/><rect x="96" y="130" width="8" height="40" fill="${c}" opacity=".8"/>`,
      lipstick: `<path d="M84 56 l32 -18 v56 h-32 z" fill="${c}"/><rect x="80" y="92" width="40" height="24" rx="2" fill="${gold}"/><rect x="76" y="116" width="48" height="86" rx="4" fill="${dark}"/><rect x="76" y="116" width="48" height="6" fill="${gold}"/>`,
      "tube-wand": `<rect x="88" y="22" width="24" height="64" rx="5" fill="${gold}"/><rect x="82" y="86" width="36" height="116" rx="12" fill="${c}"/><rect x="82" y="86" width="36" height="116" rx="12" fill="url(#sheen)"/>`,
      lashes: `<path d="M40 130 Q100 90 160 130" stroke="${dark}" stroke-width="5" fill="none"/>` +
        Array.from({ length: 13 }, (_, i) => { const x = 46 + i * 9; const y = 130 - Math.sin((i / 12) * Math.PI) * 26; return `<line x1="${x}" y1="${y}" x2="${x - 6 + i}" y2="${y - 34 - Math.sin((i / 12) * Math.PI) * 10}" stroke="${dark}" stroke-width="2"/>`; }).join("") +
        `<rect x="70" y="160" width="60" height="18" rx="9" fill="${gold}"/>`,
      brush: `<path d="M86 40 Q100 10 114 40 L110 92 H90 Z" fill="#3b2f2a"/><rect x="88" y="90" width="24" height="26" fill="${gold}"/><rect x="92" y="116" width="16" height="90" rx="6" fill="${dark}"/>`,
      sponge: `<path d="M100 40 C140 40 150 110 140 150 C132 186 68 186 60 150 C50 110 60 40 100 40 Z" fill="${c}"/><path d="M100 40 C140 40 150 110 140 150 C132 186 68 186 60 150 C50 110 60 40 100 40 Z" fill="url(#sheen)"/>`,
      curler: `<path d="M60 70 Q100 40 140 70" stroke="${gold}" stroke-width="8" fill="none"/><line x1="70" y1="78" x2="90" y2="190" stroke="${gold}" stroke-width="7"/><line x1="130" y1="78" x2="110" y2="190" stroke="${gold}" stroke-width="7"/><circle cx="90" cy="194" r="10" fill="none" stroke="${gold}" stroke-width="5"/><circle cx="110" cy="194" r="10" fill="none" stroke="${gold}" stroke-width="5"/>`,
      bag: `<path d="M74 80 Q100 40 126 80" stroke="${gold}" stroke-width="5" fill="none"/><rect x="40" y="80" width="120" height="110" rx="16" fill="${c}"/><rect x="40" y="80" width="120" height="110" rx="16" fill="url(#sheen)"/><rect x="40" y="100" width="120" height="4" fill="${gold}"/>`
    };
    return `<svg viewBox="0 0 200 220" role="img" aria-label="${esc(p.name)}" xmlns="http://www.w3.org/2000/svg">
      <defs><linearGradient id="sheen" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity=".28"/><stop offset=".35" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".08"/></linearGradient></defs>
      <ellipse cx="100" cy="208" rx="56" ry="6" fill="rgba(0,0,0,.08)"/>${shapes[p.art] || shapes.bottle}</svg>`;
  }

  /* ---------- product card ---------- */
  function card(p) {
    const swatches = p.shades && p.image ? `<p class="muted small shade-count">${p.shades.length} ${(p.shadeLabel || "Shade").toLowerCase()}s</p>` : p.shades ? `<div class="mini-swatches">${p.shades.slice(0, 6).map((s) => `<span style="background:${s.hex}" title="${esc(s.name)}"></span>`).join("")}${p.shades.length > 6 ? `<em>+${p.shades.length - 6}</em>` : ""}</div>` : "";
    return `<article class="card">
      <a href="${productUrl(p.id)}" class="card-media${p.image ? " has-photo" : ""}">${p.badge ? `<span class="badge">${esc(p.badge)}</span>` : ""}${art(p)}</a>
      <div class="card-body">
        <p class="eyebrow">${esc(catName(p.cat))}</p>
        <h3><a href="${productUrl(p.id)}">${esc(p.name)}</a></h3>
        <p class="muted small">${esc(p.tagline)}</p>
        ${swatches}
        <div class="card-foot"><span class="price">${priceLabel(p)}</span>
          <a class="btn btn-sm btn-outline" href="${productUrl(p.id)}">${p.soon ? "View" : "Choose"}</a></div>
      </div></article>`;
  }

  /* ---------- toast ---------- */
  function toast(msg) {
    let t = document.querySelector(".toast");
    if (!t) { t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); document.body.appendChild(t); }
    t.innerHTML = msg;
    t.classList.add("show");
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 3200);
  }

  /* ---------- SEO tags ---------- */
  function seo(o) {
    const head = document.head;
    const tag = (sel, make) => head.querySelector(sel) || head.appendChild(make());
    if (o.title) document.title = o.title;
    if (o.desc) tag('meta[name="description"]', () => Object.assign(document.createElement("meta"), { name: "description" })).setAttribute("content", o.desc);
    if (o.path !== undefined) tag('link[rel="canonical"]', () => Object.assign(document.createElement("link"), { rel: "canonical" })).setAttribute("href", location.origin + "/" + o.path);
    if (o.noindex) tag('meta[name="robots"]', () => Object.assign(document.createElement("meta"), { name: "robots" })).setAttribute("content", "noindex, follow");
    if (o.jsonld) { const j = document.createElement("script"); j.type = "application/ld+json"; j.textContent = JSON.stringify(o.jsonld); head.appendChild(j); }
  }

  /* ---------- header & footer ---------- */
  function header() {
    const el = document.getElementById("site-header");
    if (!el || el.dataset.ready) return;
    el.dataset.ready = "1";
    const here = location.pathname.replace(/^\//, "") || "index.html";
    const cat = window.PAGE_CAT || qs("cat");
    el.innerHTML = `
      <div class="announce">${S.comingSoon ? "Our collection is coming soon" : `Complimentary delivery on orders over ${money(S.freeShippingOver)} · Use code <b>WELCOME10</b> for 10% off your first order`}</div>
      <div class="nav-wrap">
        <button class="icon-btn menu-toggle" aria-label="Open menu" aria-expanded="false">☰</button>
        <a href="./" class="logo">${esc(S.brand)}</a>
        <nav class="main-nav" aria-label="Main">
          <a href="shop.html" class="${here === "shop.html" && !cat ? "active" : ""}">Shop All</a>
          ${window.CATEGORIES.map((c) => `<a href="${catUrl(c.id)}" class="${cat === c.id ? "active" : ""}">${esc(c.name.split(",")[0])}</a>`).join("")}
        </nav>
        <div class="nav-actions">
          <form class="search" action="shop.html" role="search"><input name="q" type="search" placeholder="Search" aria-label="Search products" value="${esc(qs("q") || "")}"></form>
          <a href="cart.html" class="icon-btn cart-link" aria-label="Shopping bag">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M5 8h14l-1 13H6L5 8z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/></svg>
            <span class="count" data-cart-count hidden>0</span></a>
        </div>
      </div>`;
    const btn = el.querySelector(".menu-toggle");
    btn.addEventListener("click", () => {
      const open = el.classList.toggle("nav-open");
      btn.setAttribute("aria-expanded", open);
    });
  }

  function footer() {
    const el = document.getElementById("site-footer");
    if (!el || el.dataset.ready) return;
    el.dataset.ready = "1";
    el.innerHTML = `
      <div class="footer-grid container">
        <div><a href="./" class="logo">${esc(S.brand)}</a><p class="muted">${esc(S.tagline)}. Cruelty-free, thoughtfully formulated, made for every skin tone.</p></div>
        <div><h2 class="foot-h">Shop</h2>${window.CATEGORIES.map((c) => `<a href="${catUrl(c.id)}">${esc(c.name)}</a>`).join("")}</div>
        <div><h2 class="foot-h">Help</h2><a href="./#shipping">Shipping & returns</a><a href="./#faq">FAQ</a><a href="cart.html">Your bag</a><a href="mailto:${esc(S.email)}">${esc(S.email)}</a><a href="tel:${esc(S.phone.replace(/[^+0-9]/g, ""))}">${esc(S.phone)}</a></div>
        <div><h2 class="foot-h">Join the inner circle</h2><p class="muted small">New launches, artistry tips and private offers.</p>
          <form class="newsletter" data-newsletter><input type="email" required placeholder="Email address" aria-label="Email address"><button class="btn btn-sm">Join</button></form></div>
      </div>
      <div class="container legal"><span>© ${new Date().getFullYear()} ${esc(S.brand)}, a brand of ${esc(S.company)} · ${esc(S.address)}</span><span>Prices include ${Math.round(S.vatRate * 100)}% VAT</span></div>`;
  }

  document.addEventListener("submit", (e) => {
    if (e.target.matches("[data-newsletter]")) {
      e.preventDefault();
      e.target.reset();
      toast("Thank you. You're on the list ✨");
    }
  });

  document.addEventListener("DOMContentLoaded", () => {
    document.title = document.title.replace("{brand}", S.brand);
    header(); footer(); updateBadge();
  });

  window.Store = { header: () => { header(); updateBadge(); }, footer, seo, Cart, Promo, totals, money, esc, qs, byId, productUrl, catUrl, catName, priceFor, minPrice, priceLabel, art, card, toast, shadeHex };
})();
