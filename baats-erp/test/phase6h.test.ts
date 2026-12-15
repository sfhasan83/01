import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { many, one, type Ctx } from '../src/core/db.ts';
import * as setup from '../src/fin/setup.ts';
import * as docs from '../src/fin/documents.ts';
import * as paylinks from '../src/fin/paylinks.ts';
import * as mdm from '../src/mdm/service.ts';
import * as inv from '../src/inv/service.ts';
import * as dms from '../src/corp/dms.ts';
import * as esign from '../src/corp/esign.ts';
import * as shop from '../src/sal/shop.ts';
import * as oauth from '../src/iam/oauth.ts';
import { buildServer } from '../src/api/server.ts';
import { createTestDb, giveRole, seedOrg, type Seed, type TestDb } from './helpers.ts';

/**
 * Phase 6h: more connectors. PayTabs and N-Genius card payments, Shopify and
 * WooCommerce orders, e-signature, and OAuth for other applications. The outside
 * services are played by small fakes; the stores' webhooks and the OAuth flow
 * go through the HTTP server as they would in use.
 */

let t: TestDb;
let s: Seed;
let admin: Ctx;
let co: string;
const SECRET = randomBytes(32);
const D = '2026-03-02';
const tx = <T>(ctx: Ctx, fn: (tx: any) => Promise<T>) => t.db.withTenant(ctx, fn);
let customer: string;

before(async () => {
  t = await createTestDb();
  s = await seedOrg(t.db);
  admin = s.adminCtx;
  co = s.units.uae;
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: co, legalName: 'Acme UAE LLC', openFrom: '2026-01-01' }));
  customer = await tx(admin, async (q) => (await one(q, `INSERT INTO mdm.parties (tenant_id, code, name, normalized_name, is_customer, country_code, currency_code, owner_unit_id, status, attributes)
      VALUES (app.tenant(), 'C1', 'Gulf Retail LLC', 'gulf retail llc', true, 'AE', 'AED', $1, 'active', '{"email":"ap@gulfretail.test"}') RETURNING id`, [co])).id);
});
after(async () => { await t.drop(); });

const sale = async (amount: number) => tx(admin, async (q) => {
  const i = await docs.createInvoice(q, admin, { companyId: co, kind: 'sales_invoice', partyId: customer, date: D, dueDate: '2026-04-01',
    lines: [{ description: 'Consulting services, March', quantity: 1, unitPrice: amount, taxCode: 'SR' }] });
  return docs.postInvoice(q, admin, i.id);
});
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

// --- Fake PayTabs and N-Genius ---------------------------------------------------------------
const PT_KEY = 'SJN9KDMG6L-JHZBHBHKNN-ZTWKKHGBBR';
function fakePaytabs() {
  const pages = new Map<string, any>();
  const calls: { path: string; body: any; auth: string }[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    const u = new URL(url), body = JSON.parse(init.body ?? '{}');
    calls.push({ path: u.pathname, body, auth: init.headers.authorization });
    if (init.headers.authorization !== PT_KEY) return json({ code: 1, message: 'Authentication failed. Check authentication header.' }, 400);
    if (body.profile_id !== 98765) return json({ code: 2, message: 'Profile not found' }, 400);
    if (u.pathname === '/payment/request') {
      const ref = `TST${randomBytes(6).toString('hex').toUpperCase()}`;
      pages.set(ref, { tran_ref: ref, tran_type: 'Sale', cart_id: body.cart_id, cart_amount: String(body.cart_amount), cart_currency: body.cart_currency, payment_result: { response_status: 'P' } });
      return json({ tran_ref: ref, redirect_url: `https://secure.paytabs.test/payment/page/${ref}` });
    }
    if (u.pathname === '/payment/query') {
      const p = pages.get(body.tran_ref);
      return p ? json(p) : json({ code: 4, message: 'Transaction not found' }, 400);
    }
    return json({ message: 'no such call' }, 404);
  }) as unknown as typeof fetch;
  const pay = (ref: string) => Object.assign(pages.get(ref).payment_result, { response_status: 'A', transaction_time: '2026-03-02T10:00:00Z' });
  return { fetchImpl, calls, pay, pages };
}
const NG_KEY = Buffer.from('apikey-uuid:secret-uuid-0123456789').toString('base64');
const OUTLET = '5edab6d7-5946-43f4-b8c7-06b29c272ecd';
function fakeNgenius() {
  const orders = new Map<string, any>();
  const calls: { path: string; body: any }[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, body: init.body ? JSON.parse(init.body) : null });
    if (u.pathname === '/identity/auth/access-token') return init.headers.authorization === `Basic ${NG_KEY}` ? json({ access_token: 'ng-token' }) : json({ message: 'Unauthorized' }, 401);
    if (init.headers.authorization !== 'Bearer ng-token') return json({ message: 'Unauthorized' }, 401);
    const m = /^\/transactions\/outlets\/([^/]+)\/orders(?:\/([^/]+))?$/.exec(u.pathname);
    if (!m || m[1] !== OUTLET) return json({ message: 'outlet not found' }, 404);
    if (!m[2] && init.method === 'POST') {
      const b = JSON.parse(init.body), ref = randomBytes(8).toString('hex');
      orders.set(ref, { reference: ref, amount: b.amount, createDateTime: '2026-03-02T09:00:00Z', _embedded: { payment: [{ state: 'STARTED' }] } });
      return json({ reference: ref, _links: { payment: { href: `https://paypage.ngenius.test/?code=${ref}` } } });
    }
    return orders.has(m[2]!) ? json(orders.get(m[2]!)) : json({ message: 'order not found' }, 404);
  }) as unknown as typeof fetch;
  const pay = (ref: string) => { orders.get(ref)._embedded.payment = [{ state: 'PURCHASED', reference: `pay-${ref}`, updateDateTime: '2026-03-02T09:05:00Z' }]; };
  return { fetchImpl, calls, pay };
}

describe('PayTabs and N-Genius card payments', () => {
  const pt = fakePaytabs(), ng = fakeNgenius();
  const both = (async (url: string, init: any) => (String(url).includes('paytabs') ? pt.fetchImpl(url, init) : ng.fetchImpl(url, init))) as unknown as typeof fetch;
  const o = { secretKey: SECRET, fetchImpl: both, paytabsBase: 'https://secure.paytabs.test', ngeniusBase: 'https://api.ngenius.test' };
  let ptLink: any;

  it('checks a PayTabs set-up before saving it', async () => {
    await assert.rejects(tx(admin, (q) => paylinks.setGateway(q, admin, o, co, { provider: 'paytabs', secretKey: PT_KEY, region: 'ARE' })), /profile id/);
    await assert.rejects(tx(admin, (q) => paylinks.setGateway(q, admin, o, co, { provider: 'paytabs', secretKey: PT_KEY, profileId: '98765', region: 'XYZ' })), /region is one of/);
    await assert.rejects(tx(admin, (q) => paylinks.setGateway(q, admin, o, co, { provider: 'paytabs', secretKey: 'SAAAAAAAAA-BBBBBBBBBB-CCCCCCCCCC', profileId: '98765', region: 'ARE' })), /Authentication failed/);
    await assert.rejects(tx(admin, (q) => paylinks.setGateway(q, admin, o, co, { provider: 'paytabs', secretKey: PT_KEY, profileId: '11111', region: 'ARE' })), /Profile not found/);
    const g = await tx(admin, (q) => paylinks.setGateway(q, admin, o, co, { provider: 'paytabs', secretKey: PT_KEY, profileId: '98765', region: 'ARE' }));
    assert.deepEqual([g.provider, g.settings, g.clearing_account], ['paytabs', { profileId: '98765', region: 'ARE' }, '1040']);
  });

  it('makes a PayTabs page with its callback, and records the receipt once PayTabs says it is paid', async () => {
    const i = await sale(1000);
    ptLink = await tx(admin, (q) => paylinks.createLink(q, admin, o, i.id, { returnUrl: 'http://localhost:3000/', noticeBase: 'https://erp.example.com' }));
    assert.equal(ptLink.provider, 'paytabs');
    assert.match(ptLink.url, /^https:\/\/secure\.paytabs\.test\/payment\/page\//);
    const req = pt.calls.find((c) => c.path === '/payment/request')!.body;
    assert.deepEqual([req.cart_amount, req.cart_currency, req.tran_type, req.callback], [1050, 'AED', 'sale', 'https://erp.example.com/v1/pay/paytabs/notice']);
    assert.match(req.cart_id, /^SI-.+-[0-9a-f]{8}$/);
    assert.equal((await tx(admin, (q) => paylinks.checkLink(q, admin, o, ptLink.id))).status, 'open');
    pt.pay(ptLink.provider_ref);
    assert.equal(await paylinks.checkOpenLinks(t.db, o), 1);
    const p = await tx(admin, (q) => one(q, `SELECT p.amount::float AS amount, a.code, p.reference FROM fin.payment_links l JOIN fin.payments p ON p.id = l.payment_id
        JOIN fin.accounts a ON a.id = p.bank_account_id WHERE l.id = $1`, [ptLink.id]));
    assert.deepEqual([p.amount, p.code, p.reference], [1050, '1040', `Card ${ptLink.provider_ref}`]);
    assert.equal(await tx(admin, (q) => docs.outstanding(q, i.id)), 0);
  });

  it('takes PayTabs callbacks only with the server key signature', async () => {
    const i = await sale(200);
    const l = await tx(admin, (q) => paylinks.createLink(q, admin, o, i.id, { returnUrl: 'http://localhost:3000/', noticeBase: 'https://erp.example.com' }));
    pt.pay(l.provider_ref);
    const raw = JSON.stringify({ tran_ref: l.provider_ref, cart_id: 'x', payment_result: { response_status: 'A' } });
    const good = createHmac('sha256', PT_KEY).update(raw).digest('hex');
    assert.equal(paylinks.verifyPaytabsSignature(good, raw, PT_KEY), true);
    assert.equal(paylinks.verifyPaytabsSignature(good, `${raw} `, PT_KEY), false);
    const app = buildServer({ db: t.db, platformAdminKey: 'k', ai: { secretKey: SECRET.toString('base64') }, connectors: { fetchImpl: both, paytabsBase: o.paytabsBase, ngeniusBase: o.ngeniusBase } });
    const forged = await app.inject({ method: 'POST', url: '/v1/pay/paytabs/notice', headers: { 'content-type': 'application/json', signature: '0'.repeat(64) }, payload: raw });
    assert.equal(forged.statusCode, 422);
    const ok = await app.inject({ method: 'POST', url: '/v1/pay/paytabs/notice', headers: { 'content-type': 'application/json', signature: good }, payload: raw });
    assert.deepEqual(ok.json(), { received: true, handled: true, status: 'paid' });
    await app.close();
  });

  it('does not change the gateway while its links are open', async () => {
    const i = await sale(300);
    const l = await tx(admin, (q) => paylinks.createLink(q, admin, o, i.id, { returnUrl: 'http://localhost:3000/', noticeBase: 'https://erp.example.com' }));
    await assert.rejects(tx(admin, (q) => paylinks.setGateway(q, admin, o, co, { provider: 'ngenius', secretKey: NG_KEY, outletRef: OUTLET, environment: 'sandbox' })), /still open/);
    await tx(admin, (q) => paylinks.cancelLink(q, admin, o, l.id));
  });

  it('switches to N-Genius, with amounts in minor units and its own notice secret', async () => {
    await assert.rejects(tx(admin, (q) => paylinks.setGateway(q, admin, o, co, { provider: 'ngenius', secretKey: NG_KEY, outletRef: 'not-a-uuid', environment: 'sandbox' })), /outlet reference/);
    await assert.rejects(tx(admin, (q) => paylinks.setGateway(q, admin, o, co, { provider: 'ngenius', secretKey: Buffer.from('wrong-key-0000000000000').toString('base64'), outletRef: OUTLET, environment: 'sandbox' })), /N-Genius refused/);
    const g = await tx(admin, (q) => paylinks.setGateway(q, admin, o, co, { provider: 'ngenius', secretKey: NG_KEY, outletRef: OUTLET, environment: 'sandbox', webhookSecret: 'ng-header-value-123456' }));
    assert.deepEqual([g.provider, g.live, g.has_webhook_secret], ['ngenius', false, true]);
    assert.equal(paylinks.isoMinorUnits(12.345, 'KWD'), 12345);
    const i = await sale(400);
    const l = await tx(admin, (q) => paylinks.createLink(q, admin, o, i.id, { returnUrl: 'http://localhost:3000/' }));
    const req = ng.calls.find((c) => c.path.endsWith('/orders') && c.body)!.body;
    assert.deepEqual([req.action, req.amount], ['PURCHASE', { currencyCode: 'AED', value: 42000 }]);
    assert.match(req.merchantAttributes.redirectUrl, /paid=SI-/);
    ng.pay(l.provider_ref);
    const app = buildServer({ db: t.db, platformAdminKey: 'k', ai: { secretKey: SECRET.toString('base64') }, connectors: { fetchImpl: both, paytabsBase: o.paytabsBase, ngeniusBase: o.ngeniusBase } });
    const raw = JSON.stringify({ eventName: 'PURCHASED', order: { reference: l.provider_ref } });
    const bad = await app.inject({ method: 'POST', url: '/v1/pay/ngenius/notice', headers: { 'content-type': 'application/json', 'x-baats-secret': 'guess' }, payload: raw });
    assert.equal(bad.statusCode, 422);
    const ok = await app.inject({ method: 'POST', url: '/v1/pay/ngenius/notice', headers: { 'content-type': 'application/json', 'x-baats-secret': 'ng-header-value-123456' }, payload: raw });
    assert.deepEqual(ok.json(), { received: true, handled: true, status: 'paid' });
    await app.close();
    const p = await tx(admin, (q) => one(q, `SELECT p.amount::float AS amount, p.reference FROM fin.payment_links l JOIN fin.payments p ON p.id = l.payment_id WHERE l.id = $1`, [l.id]));
    assert.deepEqual([p.amount, p.reference], [420, `Card pay-${l.provider_ref}`]);
  });
});

// --- Online stores -------------------------------------------------------------------------------
describe('Shopify and WooCommerce orders', () => {
  const SHOP_SECRET = 'shpss_0123456789abcdef0123';
  const WOO_SECRET = 'woo-webhook-secret-0123456789';
  let mug: string, conn: any, woo: any, main: string, web: string;
  let app: ReturnType<typeof buildServer>;
  const send = (k: any, topic: string, order: unknown, secret: string, platform: 'shopify' | 'woocommerce' = 'shopify') => {
    const raw = JSON.stringify(order);
    const sig = createHmac('sha256', secret).update(raw).digest('base64');
    const headers = platform === 'shopify' ? { 'x-shopify-hmac-sha256': sig, 'x-shopify-topic': topic } : { 'x-wc-webhook-signature': sig, 'x-wc-webhook-topic': topic };
    return app.inject({ method: 'POST', url: k.webhook_path, headers: { 'content-type': 'application/json', ...headers }, payload: raw });
  };
  const shopifyOrder = (id: number, extra: Record<string, unknown> = {}) => ({
    id, name: `#${id}`, created_at: '2026-03-03T08:00:00+04:00', currency: 'AED', email: 'sara@example.com', financial_status: 'paid', cancelled_at: null,
    taxes_included: false, total_price: '420.00', customer: { first_name: 'Sara', last_name: 'Ali' }, shipping_address: { address1: 'Marina Walk 1', city: 'Dubai', country_code: 'AE' },
    line_items: [{ sku: 'MUG-1', title: 'Coffee mug', quantity: 4, price: '100.00', total_discount: '20.00' }],
    shipping_lines: [{ title: 'Standard', price: '20.00' }], ...extra,
  });

  before(async () => {
    await tx(admin, async (q) => {
      await mdm.createUom(q, admin, { code: 'EA', name: 'Each' });
      mug = (await mdm.createItem(q, admin, { code: 'MUG-1', name: 'Coffee mug', itemType: 'stock', baseUom: 'EA' })).id;
      await mdm.createItem(q, admin, { code: 'WRAP', name: 'Gift wrap', itemType: 'service', baseUom: 'EA' });
      main = (await inv.createWarehouse(q, admin, { companyId: co, code: 'MAIN', name: 'Main warehouse' })).id;
      await inv.openingStock(q, admin, { companyId: co, warehouseId: main, date: '2026-01-01', lines: [{ itemId: mug, qty: 50, unitCost: 30 }] });
      web = (await one(q, `INSERT INTO mdm.parties (tenant_id, code, name, normalized_name, is_customer, country_code, currency_code, owner_unit_id, status)
          VALUES (app.tenant(), 'WEB', 'Web sales', 'web sales', true, 'AE', 'AED', $1, 'active') RETURNING id`, [co])).id;
    });
    app = buildServer({ db: t.db, platformAdminKey: 'k', ai: { secretKey: SECRET.toString('base64') } });
  });
  after(async () => { await app.close(); });

  it('connects a store, in the name of someone who may make the orders', async () => {
    const clerk = s.ctxOf(s.people.salesRep.userId);
    await giveRole(t.db, s, s.people.salesRep.userId, 'SHOP_ONLY', { 'int.shop.manage': {} }, co);
    await assert.rejects(tx(clerk, (q) => shop.createConnection(q, clerk, SECRET, { companyId: co, platform: 'shopify', name: 'Shop', shopUrl: 'https://acme.myshopify.com',
      customer: 'WEB', taxCode: 'SR', secret: SHOP_SECRET, warehouseId: main })), /sal\.order\.manage/);
    await assert.rejects(tx(admin, (q) => shop.createConnection(q, admin, SECRET, { companyId: co, platform: 'shopify', name: 'Shop', shopUrl: 'https://acme.myshopify.com',
      customer: 'NOPE', taxCode: 'SR', secret: SHOP_SECRET })), /no customer NOPE/);
    conn = await tx(admin, (q) => shop.createConnection(q, admin, SECRET, { companyId: co, platform: 'shopify', name: 'Acme Shopify', shopUrl: 'https://acme.myshopify.com/admin',
      customer: 'WEB', taxCode: 'SR', secret: SHOP_SECRET, warehouseId: main }));
    assert.equal(conn.shop_url, 'https://acme.myshopify.com');
    assert.equal(conn.clearing_account, '1045');
    assert.equal(conn.webhook_path, `/v1/shop/${admin.tenantId}/${conn.id}/orders`);
  });

  it('turns a paid Shopify order into a confirmed sales order and an advance, once', async () => {
    const bad = await app.inject({ method: 'POST', url: conn.webhook_path, headers: { 'content-type': 'application/json', 'x-shopify-hmac-sha256': 'AAAA', 'x-shopify-topic': 'orders/create' }, payload: JSON.stringify(shopifyOrder(1001)) });
    assert.equal(bad.statusCode, 422);
    const r = await send(conn, 'orders/create', shopifyOrder(1001), SHOP_SECRET);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json(), { received: true, handled: true, status: 'imported' });
    const again = await send(conn, 'orders/paid', shopifyOrder(1001), SHOP_SECRET);
    assert.equal(again.json().status, 'imported');
    const rows = await tx(admin, (q) => shop.listOrders(q, admin, co));
    assert.equal(rows.length, 1);
    const o = rows[0];
    assert.deepEqual([o.external_no, o.status, o.paid, o.buyer, o.warning], ['#1001', 'imported', true, 'Sara Ali', null]);
    const so = await tx(admin, (q) => one(q, `SELECT o.status, o.gross_total::float AS gross, o.notes, p.code FROM sal.orders o JOIN mdm.parties p ON p.id = o.customer_id WHERE o.no = $1`, [o.order_no]));
    // 4 x 100 less 20, plus shipping 20: 400 before VAT, 420 with it.
    assert.deepEqual([so.status, so.code], ['confirmed', 'WEB']);
    assert.match(so.notes, /Shopify order #1001: Sara Ali, sara@example\.com, Marina Walk 1, Dubai, AE/);
    assert.equal(so.gross, 420);
    const pay = await tx(admin, (q) => one(q, `SELECT p.amount::float AS amount, a.code, p.reference FROM fin.payments p JOIN fin.accounts a ON a.id = p.bank_account_id WHERE p.no = $1`, [o.receipt_no]));
    assert.deepEqual([pay.amount, pay.code, pay.reference], [420, '1045', 'Shopify #1001']);
  });

  it('flags a total that differs from the store, and makes the order of a known customer theirs', async () => {
    await tx(admin, (q) => q.query(`UPDATE mdm.parties SET attributes = '{"email":"buyer@gulfretail.test"}' WHERE id = $1`, [customer]));
    // The store charged 462 (its tax set at 15%): BAATS makes the order at its own 5% and flags the difference.
    const order = shopifyOrder(1002, { email: 'Buyer@GulfRetail.test', total_price: '462.00', financial_status: 'pending' });
    assert.equal((await send(conn, 'orders/create', order, SHOP_SECRET)).json().status, 'imported');
    const row = (await tx(admin, (q) => shop.listOrders(q, admin, co))).find((x) => x.external_no === '#1002')!;
    assert.deepEqual([row.paid, row.receipt_no], [false, null]);
    assert.match(row.warning, /BAATS totals 420 and the store 462 \(-42\)/);
    const so = await tx(admin, (q) => one(q, `SELECT p.code FROM sal.orders o JOIN mdm.parties p ON p.id = o.customer_id WHERE o.no = $1`, [row.order_no]));
    assert.equal(so.code, 'C1');
    assert.equal((await tx(admin, (q) => shop.listOrders(q, admin, co))).find((x) => x.external_no === '#1001')!.warning, null);
    // Paid later in the store: the payment is recorded then.
    assert.equal((await send(conn, 'orders/paid', { ...order, financial_status: 'paid' }, SHOP_SECRET)).json().status, 'imported');
    assert.ok((await tx(admin, (q) => shop.listOrders(q, admin, co))).find((x) => x.external_no === '#1002')!.receipt_no);
  });

  it('keeps an order it cannot make with the reason, and makes it on retry once fixed', async () => {
    const order = shopifyOrder(1003, { line_items: [{ sku: 'CANDLE-9', title: 'Candle', quantity: 1, price: '50.00', total_discount: '0.00' }], shipping_lines: [], total_price: '52.50' });
    assert.equal((await send(conn, 'orders/create', order, SHOP_SECRET)).json().status, 'needs_attention');
    const row = (await tx(admin, (q) => shop.listOrders(q, admin, co))).find((x) => x.external_no === '#1003')!;
    assert.match(row.problem, /SKU CANDLE-9 \("Candle"\) is not an item in BAATS/);
    assert.equal(await tx(admin, (q) => one(q, `SELECT count(*)::int AS n FROM sal.orders WHERE notes LIKE '%#1003%'`)).then((r) => r.n), 0);
    await tx(admin, (q) => mdm.createItem(q, admin, { code: 'CANDLE-9', name: 'Candle', itemType: 'service', baseUom: 'EA' }));
    const r = await tx(admin, (q) => shop.retryOrder(q, admin, row.id));
    assert.deepEqual([r.status, r.problem, r.warning], ['imported', null, null]);
  });

  it('ships and invoices an order, setting the store payment against the invoice', async () => {
    const row = (await tx(admin, (q) => shop.listOrders(q, admin, co))).find((x) => x.external_no === '#1001')!;
    const f = await tx(admin, (q) => shop.fulfilOrder(q, admin, row.id, { date: '2026-03-04' }));
    assert.equal(f.status, 'fulfilled');
    assert.equal(f.invoice_total, 420);
    assert.equal(f.outstanding, 0);
    const stock = await tx(admin, (q) => one(q, `SELECT coalesce(sum(qty), 0)::float AS q FROM inv.moves WHERE item_id = $1`, [mug]));
    assert.equal(stock.q, 46);
    const p = await tx(admin, (q) => one(q, `SELECT p.amount - coalesce((SELECT sum(amount) FROM fin.allocations a WHERE a.payment_id = p.id), 0) AS free FROM fin.payments p WHERE p.no = $1`, [row.receipt_no]));
    assert.equal(Number(p.free), 0);
  });

  it('cancels the sales order when the store cancels an order not yet shipped', async () => {
    const row = (await tx(admin, (q) => shop.listOrders(q, admin, co))).find((x) => x.external_no === '#1003')!;
    const r = await send(conn, 'orders/cancelled', shopifyOrder(1003, { line_items: [{ sku: 'CANDLE-9', title: 'Candle', quantity: 1, price: '50.00' }], shipping_lines: [], total_price: '52.50', cancelled_at: '2026-03-05T00:00:00Z' }), SHOP_SECRET);
    assert.equal(r.json().status, 'cancelled');
    const so = await tx(admin, (q) => one(q, 'SELECT status FROM sal.orders WHERE no = $1', [row.order_no]));
    assert.equal(so.status, 'cancelled');
    const warn = (await tx(admin, (q) => shop.listOrders(q, admin, co))).find((x) => x.external_no === '#1003')!.warning;
    assert.match(warn, /stays as the customer's advance/);
  });

  it('takes WooCommerce orders (amounts before tax) and answers its ping', async () => {
    woo = await tx(admin, (q) => shop.createConnection(q, admin, SECRET, { companyId: co, platform: 'woocommerce', name: 'Acme Woo', shopUrl: 'https://shop.acme.test',
      customer: 'WEB', taxCode: 'SR', secret: WOO_SECRET, warehouseId: main }));
    const ping = await app.inject({ method: 'POST', url: woo.webhook_path, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'webhook_id=42' });
    assert.deepEqual(ping.json(), { received: true, ping: true });
    const order = { id: 77, number: '77', status: 'processing', currency: 'AED', date_created_gmt: '2026-03-06T10:00:00', date_paid: '2026-03-06T10:01:00', total: '231.00',
      billing: { first_name: 'Omar', last_name: 'Hassan', email: 'omar@example.com', address_1: 'Al Wasl Rd 5', city: 'Dubai', country: 'AE' },
      line_items: [{ sku: 'MUG-1', name: 'Coffee mug', quantity: 2, subtotal: '200.00', total: '180.00' }, { sku: 'WRAP', name: 'Gift wrap', quantity: 1, subtotal: '10.00', total: '10.00' }],
      shipping_lines: [{ method_title: 'Courier', total: '30.00' }] };
    const r = await send(woo, 'order.created', order, WOO_SECRET, 'woocommerce');
    assert.equal(r.json().status, 'imported');
    const row = (await tx(admin, (q) => shop.listOrders(q, admin, co, { connectionId: woo.id })))[0];
    assert.deepEqual([row.external_no, row.paid, row.warning, row.total], ['#77', true, null, 231]);
    const lines = await tx(admin, (q) => many(q, `SELECT l.description, l.quantity::float AS q, l.unit_price::float AS p, l.discount::float AS d FROM sal.order_lines l JOIN sal.orders o ON o.id = l.order_id
        WHERE o.no = $1 ORDER BY l.line_no`, [row.order_no]));
    assert.deepEqual(lines.map((l) => [l.description, l.q, l.p, l.d]), [['Coffee mug', 2, 100, 20], ['Gift wrap', 1, 10, 0], ['Shipping: Courier', 1, 30, 0]]);
    // The Shopify secret does not open the WooCommerce connection.
    assert.equal((await send(woo, 'order.created', order, SHOP_SECRET, 'woocommerce')).statusCode, 422);
  });

  it('works out net prices when the store shows them with tax', () => {
    const o = shop.fromShopify(shopifyOrder(5, { taxes_included: true }));
    assert.equal(o.pricesIncludeTax, true);
    assert.deepEqual(o.lines[0], { sku: 'MUG-1', title: 'Coffee mug', quantity: 4, unitPrice: 100, discount: 20 });
  });
});

// --- E-signature -----------------------------------------------------------------------------------
describe('e-signature', () => {
  let doc: any, req: any, firstUrl: string;
  const tokenOf = (url: string) => new URLSearchParams(url.split('#')[1]).get('t')!;
  const PDF = Buffer.from('%PDF-1.4\n% a supply contract\n');

  it('sends the current version to two people in turn', async () => {
    doc = await tx(admin, (q) => dms.uploadDocument(q, admin, { unitId: co, title: 'Supply contract 2026', fileName: 'supply.pdf', contentType: 'application/pdf', contentBase64: PDF.toString('base64') }));
    await assert.rejects(tx(admin, (q) => esign.sendForSignature(q, admin, doc.id, { signers: [{ name: 'A', email: 'a@x.test' }], signBase: 'http://localhost:3000' })), /needs a name/);
    await assert.rejects(tx(admin, (q) => esign.sendForSignature(q, admin, doc.id, { signers: [{ name: 'Ann Lee', email: 'a@x.test' }, { name: 'Ann Two', email: 'A@x.test' }], signBase: 'http://localhost:3000' })), /signs once/);
    req = await tx(admin, (q) => esign.sendForSignature(q, admin, doc.id, { message: 'Please sign by Friday.', signers: [{ name: 'Fatima Al Zaabi', email: 'fatima@supplier.test' }, { name: 'John Smith', email: 'john@acme.test' }], signBase: 'http://localhost:3000' }));
    assert.equal(req.status, 'sent');
    assert.equal(req.sha256, createHash('sha256').update(PDF).digest('hex'));
    assert.deepEqual(req.signers.map((x: any) => x.status), ['pending', 'waiting']);
    assert.equal(req.link.emailed, false);
    firstUrl = req.link.url;
    assert.match(firstUrl, /^http:\/\/localhost:3000\/sign\/#t=[0-9a-f-]{36}\.sg_/);
    await assert.rejects(tx(admin, (q) => esign.sendForSignature(q, admin, doc.id, { signers: [{ name: 'Some One', email: 's@x.test' }], signBase: 'http://localhost:3000' })), /already out for signature/);
  });

  it('shows the signer the document and records the signature, then asks the next person', async () => {
    const app = buildServer({ db: t.db, platformAdminKey: 'k', ai: { secretKey: SECRET.toString('base64') } });
    const token = tokenOf(firstUrl);
    const view = await app.inject({ method: 'POST', url: '/v1/sign/view', payload: { token } });
    assert.equal(view.statusCode, 200);
    assert.deepEqual([view.json().title, view.json().signer, view.json().message, view.json().file.name], ['Supply contract 2026', 'Fatima Al Zaabi', 'Please sign by Friday.', 'supply.pdf']);
    const file = await app.inject({ method: 'POST', url: '/v1/sign/file', payload: { token } });
    assert.deepEqual(file.rawPayload, PDF);
    const wrong = await app.inject({ method: 'POST', url: '/v1/sign/sign', payload: { token, typedName: 'Someone Else', agree: true } });
    assert.equal(wrong.statusCode, 422);
    assert.match(wrong.json().message, /type your name as it appears here: Fatima Al Zaabi/);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/sign/sign', payload: { token, typedName: 'Fatima Al Zaabi', agree: false } })).statusCode, 422);
    const ok = await app.inject({ method: 'POST', url: '/v1/sign/sign', headers: { 'user-agent': 'TestBrowser/1.0' }, payload: { token, typedName: '  fatima al-zaabi ', agree: true } });
    assert.deepEqual(ok.json(), { status: 'signed', next: 'John Smith' });
    // The link is used up.
    assert.equal((await app.inject({ method: 'POST', url: '/v1/sign/view', payload: { token } })).statusCode, 404);
    const next = await tx(admin, (q) => esign.resendLink(q, admin, req.id, 'http://localhost:3000'));
    assert.equal(next.signer, 'John Smith');
    const done = await app.inject({ method: 'POST', url: '/v1/sign/sign', payload: { token: tokenOf(next.url), typedName: 'John Smith', agree: true } });
    assert.equal(done.json().status, 'completed');
    await app.close();
    const r = await tx(admin, (q) => esign.getRequest(q, admin, req.id));
    assert.equal(r.status, 'completed');
    assert.deepEqual(r.signers.map((x: any) => [x.status, x.typed_name]), [['signed', 'fatima al-zaabi'], ['signed', 'John Smith']]);
    const cert = await tx(admin, (q) => dms.download(q, admin, r.certificate_document_id));
    assert.equal(cert.content_type, 'application/pdf');
    const text = cert.content.toString('latin1');
    assert.ok(text.startsWith('%PDF-1.4'));
    assert.ok(text.includes(r.sha256));
    assert.ok(text.includes('TestBrowser/1.0'));
    const attached = await tx(admin, (q) => dms.listDocuments(q, admin, { entityType: 'dms.document', entityId: doc.id }));
    assert.equal(attached[0].category, 'signature_certificate');
  });

  it('lets a signer decline, which ends the request', async () => {
    await tx(admin, (q) => dms.addVersion(q, admin, doc.id, { fileName: 'supply-v2.pdf', contentBase64: Buffer.from('%PDF-1.4\n% v2\n').toString('base64') }));
    const r = await tx(admin, (q) => esign.sendForSignature(q, admin, doc.id, { signers: [{ name: 'Fatima Al Zaabi', email: 'fatima@supplier.test' }], signBase: 'http://localhost:3000' }));
    assert.equal(r.version, 2);
    await assert.rejects(esign.decline(t.db, tokenOf(r.link.url), { reason: '' }), /say why/);
    assert.deepEqual(await esign.decline(t.db, tokenOf(r.link.url), { reason: 'The price in clause 4 is wrong' }), { status: 'declined' });
    const back = await tx(admin, (q) => esign.getRequest(q, admin, r.id));
    assert.deepEqual([back.status, back.signers[0].decline_reason], ['declined', 'The price in clause 4 is wrong']);
    await assert.rejects(esign.signerView(t.db, tokenOf(r.link.url)), /signing link/);
  });
});

// --- OAuth -------------------------------------------------------------------------------------------
describe('OAuth for other applications', () => {
  let app: ReturnType<typeof buildServer>, client: any, conf: any;
  const verifier = randomBytes(40).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const REDIRECT = 'https://app.example.com/callback';
  const form = (b: Record<string, string>, auth?: string) => ({ method: 'POST' as const, url: '/v1/oauth/token', payload: new URLSearchParams(b).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(auth ? { authorization: auth } : {}) } });
  let tokens: any;

  before(() => { app = buildServer({ db: t.db, platformAdminKey: 'k', ai: { secretKey: SECRET.toString('base64') } }); });
  after(async () => { await app.close(); });

  it('registers applications with checked redirect addresses and scopes', async () => {
    await assert.rejects(tx(admin, (q) => oauth.createClient(q, admin, { name: 'X', redirectUris: ['http://app.example.com/cb'], scopes: ['fin'], confidential: false })), /https, http:\/\/localhost/);
    await assert.rejects(tx(admin, (q) => oauth.createClient(q, admin, { name: 'X', redirectUris: [REDIRECT], scopes: ['iam'], confidential: false })), /unknown scope iam/);
    client = await tx(admin, (q) => oauth.createClient(q, admin, { name: 'Expense app', redirectUris: [REDIRECT, 'com.example.expenses:/done'], scopes: ['profile', 'fin', 'offline_access'], confidential: false }));
    assert.equal(client.client_secret, null);
    assert.match(client.client_id, /^[0-9a-f-]{36}\.oc_/);
    conf = await tx(admin, (q) => oauth.createClient(q, admin, { name: 'Server app', redirectUris: ['http://localhost:8080/cb'], scopes: ['sal'], confidential: true }));
    assert.match(conf.client_secret, /^ocs_/);
    const info = await oauth.clientInfo(t.db, { clientId: client.client_id, redirectUri: REDIRECT, scope: 'profile fin:read offline_access' });
    assert.equal(info.name, 'Expense app');
    assert.deepEqual(info.scopes.map((x) => x.scope), ['profile', 'fin:read', 'offline_access']);
    await assert.rejects(oauth.clientInfo(t.db, { clientId: client.client_id, redirectUri: 'https://evil.example.com/cb', scope: 'fin' }), /not one registered/);
    await assert.rejects(oauth.clientInfo(t.db, { clientId: client.client_id, redirectUri: REDIRECT, scope: 'sal' }), /may not ask for sal/);
  });

  it('gives a code after the person agrees, and tokens for the code with the PKCE verifier', async () => {
    const q = { clientId: client.client_id, redirectUri: REDIRECT, scope: 'profile fin:read offline_access', state: 'xyz', codeChallenge: challenge, codeChallengeMethod: 'S256' };
    await assert.rejects(tx(admin, (x) => oauth.approve(x, admin, { ...q, codeChallengeMethod: 'plain' })), /S256/);
    const a = await tx(admin, (x) => oauth.approve(x, admin, q));
    const back = new URL(a.redirect);
    assert.equal(back.origin + back.pathname, REDIRECT);
    assert.equal(back.searchParams.get('state'), 'xyz');
    const code = back.searchParams.get('code')!;
    const bad = await app.inject(form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: randomBytes(40).toString('base64url') }));
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error, 'invalid_grant');
    // A failed try does not use the code up.
    const r = await app.inject(form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier }));
    assert.equal(r.statusCode, 200);
    tokens = r.json();
    assert.deepEqual([tokens.token_type, tokens.expires_in, tokens.scope], ['Bearer', 3600, 'profile fin:read offline_access']);
    assert.match(tokens.refresh_token, /\.or_/);
    assert.equal(r.headers['cache-control'], 'no-store');
    const twice = await app.inject(form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier }));
    assert.equal(twice.json().error, 'invalid_grant');
    // Using the code twice ends what it gave.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${tokens.access_token}` } })).statusCode, 401);
  });

  it('lets the application into what it was given, and nothing else', async () => {
    const a = await tx(admin, (x) => oauth.approve(x, admin, { clientId: client.client_id, redirectUri: REDIRECT, scope: 'profile fin:read offline_access', codeChallenge: challenge, codeChallengeMethod: 'S256' }));
    const code = new URL(a.redirect).searchParams.get('code')!;
    tokens = (await app.inject(form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier }))).json();
    const h = { authorization: `Bearer ${tokens.access_token}` };
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: h })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: `/v1/fin/companies/${co}/payment-links`, headers: h })).statusCode, 200);
    const write = await app.inject({ method: 'POST', url: `/v1/fin/invoices/${randomBytes(16).toString('hex').replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')}/payment-link`, headers: h, payload: {} });
    assert.equal(write.statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/iam/users', headers: h })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/org/employees', headers: h })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/oauth/approve', headers: h, payload: {} })).statusCode, 403);
    const mine = await tx(admin, (x) => oauth.myApps(x, admin));
    assert.deepEqual(mine.map((m: any) => m.name), ['Expense app']);
  });

  it('replaces the refresh token at each use, and a reused one ends the line', async () => {
    const r1 = (await app.inject(form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }))).json();
    assert.match(r1.access_token, /\.ot_/);
    assert.notEqual(r1.refresh_token, tokens.refresh_token);
    const widen = await app.inject(form({ grant_type: 'refresh_token', refresh_token: r1.refresh_token, client_id: client.client_id, scope: 'fin' }));
    assert.equal(widen.json().error, 'invalid_scope');
    const reuse = await app.inject(form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }));
    assert.equal(reuse.json().error, 'invalid_grant');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${r1.access_token}` } })).statusCode, 401);
  });

  it('asks a confidential application for its secret, and revokes on request', async () => {
    const vc = randomBytes(40).toString('base64url');
    const a = await tx(admin, (x) => oauth.approve(x, admin, { clientId: conf.client_id, redirectUri: 'http://localhost:8080/cb', scope: 'sal',
      codeChallenge: createHash('sha256').update(vc).digest('base64url'), codeChallengeMethod: 'S256' }));
    const code = new URL(a.redirect).searchParams.get('code')!;
    const noSecret = await app.inject(form({ grant_type: 'authorization_code', code, redirect_uri: 'http://localhost:8080/cb', client_id: conf.client_id, code_verifier: vc }));
    assert.equal(noSecret.statusCode, 401);
    assert.equal(noSecret.json().error, 'invalid_client');
    const basic = `Basic ${Buffer.from(`${conf.client_id}:${conf.client_secret}`).toString('base64')}`;
    const tk = await app.inject(form({ grant_type: 'authorization_code', code, redirect_uri: 'http://localhost:8080/cb', code_verifier: vc }, basic));
    assert.equal(tk.statusCode, 200);
    assert.equal(tk.json().refresh_token, undefined);
    const h = { authorization: `Bearer ${tk.json().access_token}` };
    assert.equal((await app.inject({ method: 'GET', url: `/v1/sal/companies/${co}/shop-orders`, headers: h })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/oauth/revoke', payload: new URLSearchParams({ token: tk.json().access_token }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basic } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: `/v1/sal/companies/${co}/shop-orders`, headers: h })).statusCode, 401);
    const meta = await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server', headers: { host: 'erp.example.com' } });
    assert.equal(meta.json().token_endpoint, 'http://erp.example.com/v1/oauth/token');
  });
});
