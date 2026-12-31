// Browser check of the hardened build: serves src/ (no CSP) and dist/ (with the production
// headers), opens every page in Chromium and fails on CSP violations, script errors, or any
// difference in visible text or JSON-LD between the two.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { SECURITY_HEADERS } from './config.mjs';

// Playwright is installed globally in CI/dev images; require() finds it there.
const { chromium } = createRequire(import.meta.url)('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
// Local test runs on plain http, so leave out the two rules that only make sense on https.
const testHeaders = { ...SECURITY_HEADERS, 'Content-Security-Policy': SECURITY_HEADERS['Content-Security-Policy'].replace('; upgrade-insecure-requests', '') };
delete testHeaders['Strict-Transport-Security'];

function serve(dir, headers) {
  const srv = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(dir, p);
    if (!f.startsWith(dir) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', ...headers });
    res.end(fs.readFileSync(f));
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

const pages = fs.readdirSync(path.join(ROOT, 'src'), { recursive: true }).filter((f) => f.endsWith('.html')).map((f) => f.split(path.sep).join('/'));
const src = await serve(path.join(ROOT, 'src'), {});
const dist = await serve(path.join(ROOT, 'dist'), testHeaders);
const browser = await chromium.launch();
let failures = 0;

async function snapshot(port, page) {
  const ctx = await browser.newContext();
  const tab = await ctx.newPage();
  const errors = [];
  tab.on('pageerror', (e) => errors.push('script error: ' + e.message));
  tab.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
  await tab.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => console.error('CSP blocked ' + e.violatedDirective + ' ' + e.blockedURI)));
  await tab.goto(`http://127.0.0.1:${port}/${page}`, { waitUntil: 'networkidle' });
  const data = await tab.evaluate(() => ({
    text: document.body.innerText.replace(/\s+/g, ' ').trim(),
    title: document.title,
    ld: [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => JSON.stringify(JSON.parse(s.textContent))),
    catalog: document.getElementById('catalog-data')?.textContent ?? null,
  }));
  await ctx.close();
  return { ...data, errors };
}

for (const page of pages) {
  const a = await snapshot(src.address().port, page);
  const b = await snapshot(dist.address().port, page);
  const problems = [...b.errors];
  if (a.text !== b.text) problems.push('visible text differs');
  if (a.title !== b.title) problems.push('title differs');
  if (JSON.stringify(a.ld) !== JSON.stringify(b.ld)) problems.push('JSON-LD differs');
  if (a.catalog !== null && JSON.stringify(JSON.parse(a.catalog)) !== JSON.stringify(JSON.parse(b.catalog))) problems.push('catalog differs');
  if (b.text.length < 50) problems.push('page looks empty');
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${page} (${b.text.length} chars, ${b.ld.length} JSON-LD)`);
  problems.forEach((p) => console.log('     - ' + p));
  failures += problems.length ? 1 : 0;
}
// Shopping flow on the hardened build, with a test price given to the first product.
{
  const ctx = await browser.newContext();
  const tab = await ctx.newPage();
  const errors = [];
  tab.on('pageerror', (e) => errors.push('script error: ' + e.message));
  tab.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
  await ctx.route(/\/index\.html$|\/$/, async (route) => {
    const r = await route.fetch();
    const body = (await r.text()).replace('"availability":"Coming soon"', '"availability":"InStock","price":"19.99"');
    route.fulfill({ response: r, body });
  });
  const base = `http://127.0.0.1:${dist.address().port}`;
  await tab.goto(base + '/index.html', { waitUntil: 'networkidle' });
  const ld = await tab.locator('script[type="application/ld+json"]').count();
  if (ld < 2) errors.push('Product JSON-LD was not added for the priced item');
  await tab.locator('[data-bag]').first().click();
  await tab.goto(base + '/checkout.html', { waitUntil: 'networkidle' });
  const items = await tab.locator('#items .item').count();
  if (items !== 1) errors.push(`checkout shows ${items} items, expected 1`);
  if (!(await tab.locator('#sum').innerText()).includes('$19.99')) errors.push('checkout total missing $19.99');
  console.log(`${errors.length ? 'FAIL' : 'ok  '} shopping flow (price, schema, cart, checkout)`);
  errors.forEach((p) => console.log('     - ' + p));
  failures += errors.length ? 1 : 0;
  await ctx.close();
}
await browser.close(); src.close(); dist.close();
if (failures) { console.log(`${failures} page(s) failed`); process.exit(1); }
console.log('All pages passed.');
