# Rovimint website: SEO and AI discoverability

Live site: https://rovimint.baatsllc.com/ (Hostinger, folder `domains/baatsllc.com/public_html/rovimint`).
This folder keeps copies of the files added or changed on 15 Dec 2026.

## What changed on the live site

| File | Change |
|---|---|
| `index.html` | New title, meta description, keywords, robots meta, canonical, hreflang en-US, Open Graph and X/Twitter tags. Organization + OnlineStore, WebSite, WebPage and FAQPage JSON-LD. Visible FAQ section (5 questions). Footer "Shipping information" now links to a real page. Script that turns the product catalog into Product JSON-LD (USD offers, US shipping, 30-day return policy). |
| `robots.txt` | Explicitly allows Googlebot, Bingbot, OAI-SearchBot, ChatGPT-User, GPTBot, Claude-SearchBot, Claude-User, ClaudeBot, PerplexityBot, Google-Extended, Applebot-Extended and others. Sitemap line kept. |
| `sitemap.xml` | Adds the shipping page and lastmod dates. |
| `shipping-policy.html` | New crawlable shipping page (US, USD, Amazon delivery), based on the old pop-up text. |
| `llms.txt` | New plain-language summary for AI assistants. |
| `logo.svg` | Brand logo used by the Organization schema. |
| `94e40ccd0e651a88d6e2a628725d17d6.txt` | IndexNow key file (lets Bing and others be pinged when pages change). |

`og-image.png` here is the share image (1200x630). It still needs uploading by hand (see below).

## Adding products (US listings)

Paste product objects into the `<script type="application/json" id="catalog-data">[]</script>` block in `index.html`.
Use `product-template.json` as the pattern. Fields:

- `id`, `name` (required), `price` (number, USD), `amazonUrl` (must be an amazon.com link)
- `image` (https URL), `description`, `category`
- For Google/Bing product results: `sku`, `gtin` (UPC/EAN from your Amazon listing), `brand`, `availability` (InStock, OutOfStock, PreOrder, BackOrder)

Product cards and Product structured data are generated automatically from this list.
