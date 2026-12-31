# Silkara — online store

The e-commerce website for **Silkara** luxury makeup (silkara.baatsllc.com).
Plain HTML, CSS and JavaScript: no build step, no server code. Open `index.html` in a browser or upload the folder to any web host.

## Pages
| Page | What it does |
|---|---|
| `index.html` | Home: hero, shop-by-category tiles, bestsellers, brand story, new arrivals, FAQ |
| `shop.html`, `shop/<cat>.html` | All products grouped by category, static category pages, search (`?q=mascara`) and sorting |
| `products/<id>.html` | Product page (static, built by tools/build-pages.js; old `product.html?id=…` links redirect here): choose formula/finish, shade swatches, quantity, add to bag |
| `cart.html` | Shopping bag: change quantities, remove items, promo code, free-delivery progress |
| `checkout.html` | Checkout: contact, delivery address, delivery method, payment (card, Apple Pay, cash on delivery) |
| `confirmation.html` | Order confirmation with order number and summary |

## What is on the site
The website shows only the products listed in `tools/live-products.txt` (8 since 31 December 2026). The other products are kept in `catalogue/`, with their copy, prices and pictures, and are not uploaded. To bring some back, add their ids to the list and run `node tools/build-live.js && node tools/build-pages.js && node tools/build-catalog.js`. The category menu, category pages and home page category tiles were removed on the same day; they are in the git history (commit "Show every Silkara product as Coming soon").
**Upload everything except `catalogue/`, `tools/` and `README.md`.**

## Editing
- **Brand, currency, delivery prices, VAT, promo codes, contact details:** `assets/js/config.js`
- **Products, prices, variants and shades:** `catalogue/products.js` (31 products across 7 categories)
- **Photographed range (240 products, shown as "Coming soon"):** copy is in `tools/range-copy.txt`; `python3 tools/build-range.py <folder>` turns it and the supplier catalogue download into `catalogue/range.js` and `catalogue/img/range/`. "Coming soon" products have no price or offer data and are left out of `catalog.json`, so the server refuses to sell them. To sell one, give it a `price` and remove `soon`, then rebuild
- **After editing products, prices or config:** run `node tools/build-pages.js && node tools/build-catalog.js` (and `node tools/render-images.js` first if the product art changed). Search titles and "About" copy for each page live in `tools/seo-copy.js`. This rebuilds the static product pages (`products/<id>.html`), category pages (`shop/<cat>.html`), the pre-rendered `shop.html` and `sitemap.xml`, so search engines see real content without running JavaScript.
- **Colours and fonts:** the variables at the top of `assets/css/style.css`

Product images are drawn illustrations coloured by the selected shade. Replace them with real photos when product photography is ready.

**Whole-store switch:** `comingSoon: true` in `assets/js/config.js` shows every product as "Coming soon" and empties `catalog.json`, so nothing can be bought. Set it to `false` and rebuild to put the priced products back on sale.

## Before going live
1. **Payments:** checkout is in demo mode. No money is taken and card details are never stored. Connect a payment provider (Stripe, PayTabs, Telr or Checkout.com work in the UAE) or move the catalogue to a hosted platform such as Shopify.
2. **Orders:** orders are only saved in the shopper's browser. A payment provider or platform will email you each order and keep records.
3. **Policies:** add real terms of sale, privacy and returns pages, and real contact details in `config.js`.
