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
