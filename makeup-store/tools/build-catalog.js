#!/usr/bin/env node
/*
 * Builds catalog.json from assets/js/config.js and assets/js/products.js.
 * The server (lib.php) uses catalog.json to check prices, so customers
 * can't change what they pay. Run this after editing products or prices:
 *   node tools/build-catalog.js
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");
const ctx = { window: {} };
vm.createContext(ctx);
for (const f of ["assets/js/config.js", "assets/js/products.js", "assets/js/range.js"]) {
  vm.runInContext(fs.readFileSync(path.join(root, f), "utf8"), ctx, { filename: f });
}
const S = ctx.window.STORE;
const catalog = {
  currency: S.currency,
  vatRate: S.vatRate,
  freeShippingOver: S.freeShippingOver,
  shipping: S.shipping,
  promoCodes: S.promoCodes,
  products: ctx.window.PRODUCTS.filter((p) => !p.soon).map((p) => ({
    id: p.id,
    name: p.name,
    price: p.price,
    variantPrices: p.variantPrices || {},
    variants: p.variants || [],
    shades: (p.shades || []).map((s) => s.name)
  }))
};
fs.writeFileSync(path.join(root, "catalog.json"), JSON.stringify(catalog, null, 1) + "\n");
console.log(`catalog.json: ${catalog.products.length} products`);
