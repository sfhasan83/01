#!/usr/bin/env node
/*
 * Renders a square JPEG of each product's illustration to catalogue/img/products/<id>.jpg,
 * for search results, Google Merchant listings and social link previews.
 * Needs Playwright (Chromium). Replace with real product photos when you have them
 * (same file names), then run tools/build-pages.js.
 *   node tools/render-images.js
 */
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright");

const root = path.join(__dirname, "..");
const out = path.join(root, "catalogue/img/products");
fs.mkdirSync(out, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 800, height: 800 }, deviceScaleFactor: 1 });
  const js = ["assets/js/config.js", "catalogue/products.js", "assets/js/store.js"].map((f) => fs.readFileSync(path.join(root, f), "utf8")).join("\n;\n");
  await page.setContent(`<!DOCTYPE html><html><head><style>
    html,body{margin:0;width:800px;height:800px}
    body{display:flex;align-items:center;justify-content:center;background:radial-gradient(circle at 50% 40%,#fbf3ef,#f1e1da)}
    svg{width:620px;height:620px}</style></head><body><div id="art"></div></body></html>`);
  await page.addScriptTag({ content: js });
  const ids = await page.evaluate(() => PRODUCTS.map((p) => p.id));
  for (const id of ids) {
    await page.evaluate((id) => { const p = Store.byId(id); document.getElementById("art").innerHTML = Store.art(p, p.shades ? p.shades[Math.min(2, p.shades.length - 1)].name : ""); }, id);
    await page.screenshot({ path: path.join(out, `${id}.jpg`), type: "jpeg", quality: 85 });
  }
  await browser.close();
  console.log(`rendered ${ids.length} product images to catalogue/img/products/`);
})();
