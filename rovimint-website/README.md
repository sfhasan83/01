# Rovimint website: hardened build

`src/` is the readable site (a copy of what is live at https://rovimint.baatsllc.com/).
`dist/` is the hardened copy to upload to `public_html/rovimint/` on Hostinger.

```
npm install
npm run build   # src/ -> dist/
npm test        # opens every page in Chromium and compares src/ with dist/
```

## What the build adds

| Protection | How |
|---|---|
| Minified code, comments stripped | Terser for JS (comments, `console.log`, local names removed), clean-css for CSS, html-minifier for HTML. No source maps are published. |
| No inline scripts | Every inline `<script>` moves to `assets/js/*.js`, so the Content-Security-Policy can forbid inline code (blocks most injected-script attacks). |
| Tamper evidence | Every JS/CSS file gets a content-hash name and a Subresource Integrity hash. A browser refuses a file that was changed after the build. `build-manifest.json` lists the SHA-384 of every output file. |
| Security headers (`.htaccess`) | Content-Security-Policy, HSTS, X-Frame-Options and `frame-ancestors 'none'` (no framing), nosniff, Referrer-Policy, Permissions-Policy, Cross-Origin-Opener-Policy. |
| One address only | HTTP and any other host name (including `baatsllc.com/rovimint/`) redirect with 301 to `https://rovimint.baatsllc.com/`. |
| Hotlink protection | Other websites cannot embed our images. Search engines, social networks, AI assistants and visitors with no referrer are still allowed. |
| Blocked files | `store-lib.php`, `*.example.php`, dotfiles, maps, logs, backups, `.md` files, and directory listings. |
| Checkout endpoints | `checkout.php` and `paypal.php` accept only JSON POSTs from our own pages (Origin and Sec-Fetch-Site checks), refuse large bodies, and limit each visitor to 20 attempts per 10 minutes. Secret keys stay in `/home/<user>/rovimint-private/`, outside `public_html`. Prices are always read on the server. PHP comments are stripped. |

## What stays the same, on purpose

- Page text, titles, JSON-LD schema and the product catalog are identical (the test checks this), so Google, Bing, ChatGPT and other AI search tools see exactly the same content.
- `robots.txt`, `llms.txt`, `sitemap.xml`, verification files and images are not part of the build and are not touched.

## Limits

Anything a browser downloads can be saved and copied. These rules make the site harder to tamper with, frame, hotlink or attack, and make the code harder to read. They cannot make a public website impossible to copy.

## Deploying

Upload everything in `dist/` (including `.htaccess` and `assets/`) to `domains/baatsllc.com/public_html/rovimint/`, replacing the old files, then clear the Hostinger cache. Old unhashed `store.css`, `products/product.js` and `products/style.css` are then unused and can be deleted.

## Shopping assistant (AI chat)

Every page except checkout shows an "Ask Rovimint AI" button. It opens a small chat that answers shopper questions about products, shipping, returns and payment.

- `assistant.js` / `assistant.css`: the chat window. No inline code; it only talks to `assistant.php` on this site, so the CSP did not need to change. Replies are shown as plain text (links are built as elements, never as HTML).
- `assistant.php`: calls the Claude API (model `claude-opus-5-5`, low effort, prompt caching, server-side refusal fallback). Same Origin / Sec-Fetch-Site / size checks as checkout, 10 messages per visitor per 10 minutes, and a site-wide daily cap (1440 answers by default, about one a minute).
- What it knows: the text of the home page, product list and policy pages (`assistant-kb.php`, written by the build and blocked from direct download), plus the live catalog in `index.html` and `llms.txt`, read on each request. It is told not to invent prices, stock or policies and to send order questions to ceo@baatsllc.com.
- API key: create `/home/<user>/rovimint-private/anthropic-config.php` (outside `public_html`):

  ```php
  <?php return ['api_key' => 'sk-ant-...'];   // optional: 'daily_limit' => 1440
  ```

  Until that file exists, the chat shows "Our AI assistant is coming soon" and makes no API calls.
