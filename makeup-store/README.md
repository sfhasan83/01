# Silkara — online store

The e-commerce website for **Silkara** luxury makeup (silkara.baatsllc.com).
Plain HTML, CSS and JavaScript: no build step, no server code. Open `index.html` in a browser or upload the folder to any web host.

## Pages
| Page | What it does |
|---|---|
| `index.html` | Home: hero, shop-by-category tiles, bestsellers, brand story, new arrivals, FAQ |
| `shop.html` | All products grouped by category, with category filter (`?cat=lips`), search (`?q=mascara`) and sorting |
| `product.html?id=…` | Product page: choose formula/finish, shade swatches, quantity, add to bag |
| `cart.html` | Shopping bag: change quantities, remove items, promo code, free-delivery progress |
| `checkout.html` | Checkout: contact, delivery address, delivery method, payment (card, Apple Pay, cash on delivery) |
| `confirmation.html` | Order confirmation with order number and summary |

## Editing
- **Brand, currency, delivery prices, VAT, promo codes, contact details:** `assets/js/config.js`
- **Products, prices, variants and shades:** `assets/js/products.js` (31 products across 7 categories)
- **Colours and fonts:** the variables at the top of `assets/css/style.css`

Product images are drawn illustrations coloured by the selected shade. Replace them with real photos when product photography is ready.

## Before going live
1. **Payments:** checkout is in demo mode. No money is taken and card details are never stored. Connect a payment provider (Stripe, PayTabs, Telr or Checkout.com work in the UAE) or move the catalogue to a hosted platform such as Shopify.
2. **Orders:** orders are only saved in the shopper's browser. A payment provider or platform will email you each order and keep records.
3. **Policies:** add real terms of sale, privacy and returns pages, and real contact details in `config.js`.
