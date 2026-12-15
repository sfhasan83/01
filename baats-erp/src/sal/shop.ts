import { createHmac, timingSafeEqual } from 'node:crypto';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Db, type Tx } from '../core/db.ts';
import { authorize, decide } from '../iam/authz.ts';
import { open, seal } from '../ai/secrets.ts';
import { company, resolveAccount, roundMoney } from '../fin/ledger.ts';
import { allocateAdvance, outstanding, postInvoice, recordPayment } from '../fin/documents.ts';
import { cancelOrder, confirmOrder, createQuotation, deliver, invoiceOrder, type SalesLineInput } from './service.ts';
import { warehouse } from '../inv/service.ts';

/**
 * Online store orders. A Shopify or WooCommerce store sends each order to BAATS
 * as a signed webhook; BAATS makes a confirmed sales order from it, with the items
 * matched by SKU (the item code or barcode) and shipping as its own line. An order
 * paid in the store is recorded as the customer's advance into a clearing account
 * (1045) until the store's payout reaches the bank. "Ship and invoice" then
 * delivers the goods, posts the invoice and sets the advance against it. An
 * order that cannot be made (an unknown SKU, another currency) waits with the
 * reason, and is retried once that is fixed. Buyers who are not customers in
 * BAATS go to the store's own customer (web sales), with their name and address
 * on the order, so no customer record waits for approval.
 */

export type Platform = 'shopify' | 'woocommerce';
export const PLATFORMS: Record<Platform, string> = { shopify: 'Shopify', woocommerce: 'WooCommerce' };

/** An order as both stores describe it. */
export interface StoreOrder {
  id: string; no: string; date: string; currency: string; email: string | null; buyer: string; address: string;
  paid: boolean; cancelled: boolean; pricesIncludeTax: boolean; total: number;
  lines: { sku: string; title: string; quantity: number; unitPrice: number; discount: number }[];
  shipping: { title: string; amount: number }[];
}

const num = (v: unknown) => { const n = Number(v ?? 0); return Number.isFinite(n) ? n : 0; };
const day = (v: unknown) => { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10); };

/** Shopify's order (Admin REST and webhook payload). */
export function fromShopify(o: any): StoreOrder {
  const a = o.shipping_address ?? o.billing_address ?? {};
  const name = [o.customer?.first_name, o.customer?.last_name].filter(Boolean).join(' ') || a.name || o.email || 'Web customer';
  return {
    id: String(o.id), no: String(o.name ?? o.order_number ?? o.id), date: day(o.processed_at ?? o.created_at), currency: String(o.currency ?? '').toUpperCase(),
    email: o.email ?? o.customer?.email ?? null, buyer: name, address: [a.address1, a.city, a.country_code ?? a.country].filter(Boolean).join(', '),
    paid: ['paid', 'partially_refunded'].includes(o.financial_status), cancelled: !!o.cancelled_at || o.financial_status === 'refunded' || o.financial_status === 'voided',
    pricesIncludeTax: !!o.taxes_included, total: num(o.total_price),
    lines: (o.line_items ?? []).map((l: any) => ({ sku: String(l.sku ?? '').trim(), title: String(l.title ?? l.name ?? ''), quantity: num(l.quantity),
      unitPrice: num(l.price), discount: l.discount_allocations?.length ? l.discount_allocations.reduce((s: number, d: any) => s + num(d.amount), 0) : num(l.total_discount) })),
    shipping: (o.shipping_lines ?? []).map((s: any) => ({ title: String(s.title ?? 'Shipping'), amount: num(s.discounted_price ?? s.price) })),
  };
}

/** WooCommerce's order (REST API v3 and webhook payload). Line amounts there are before tax. */
export function fromWoo(o: any): StoreOrder {
  const b = o.billing ?? {}, sh = o.shipping ?? {};
  const where = sh.address_1 ? sh : b;
  return {
    id: String(o.id), no: `#${o.number ?? o.id}`, date: day(o.date_created_gmt ? `${o.date_created_gmt}Z` : o.date_created), currency: String(o.currency ?? '').toUpperCase(),
    email: b.email || null, buyer: [b.first_name, b.last_name].filter(Boolean).join(' ') || b.company || b.email || 'Web customer',
    address: [where.address_1, where.city, where.country].filter(Boolean).join(', '),
    paid: !!o.date_paid || ['processing', 'completed'].includes(o.status), cancelled: ['cancelled', 'refunded', 'failed'].includes(o.status),
    pricesIncludeTax: false, total: num(o.total),
    lines: (o.line_items ?? []).map((l: any) => {
      const q = num(l.quantity) || 1;
      return { sku: String(l.sku ?? '').trim(), title: String(l.name ?? ''), quantity: num(l.quantity), unitPrice: num(l.subtotal) / q, discount: num(l.subtotal) - num(l.total) };
    }),
    shipping: (o.shipping_lines ?? []).map((s: any) => ({ title: String(s.method_title ?? 'Shipping'), amount: num(s.total) })),
  };
}

/** Both stores sign the body exactly as sent: base64 HMAC-SHA256 with the webhook secret. */
export function verifyStoreSignature(signature: string, raw: string, secret: string): boolean {
  const expect = createHmac('sha256', secret).update(raw).digest();
  let got: Buffer;
  try { got = Buffer.from(signature, 'base64'); } catch { return false; }
  return got.length === expect.length && timingSafeEqual(got, expect);
}

// --- Connections ------------------------------------------------------------------------------

async function clearingAccount(tx: Tx, companyId: string): Promise<string> {
  const existing = await one(tx, `SELECT id FROM fin.accounts WHERE company_id = $1 AND code = '1045'`, [companyId]);
  if (existing) return existing.id;
  const bank = await one(tx, `SELECT parent_id FROM fin.accounts WHERE company_id = $1 AND system_role = 'bank'`, [companyId]);
  return (await one(tx, `INSERT INTO fin.accounts (tenant_id, company_id, code, name, type, parent_id)
      VALUES (app.tenant(), $1, '1045', 'Online Store Payments Clearing', 'asset', $2) RETURNING id`, [companyId, bank?.parent_id ?? null])).id;
}

export interface ConnectionInput {
  companyId: string; platform: Platform; name: string; shopUrl: string; customer: string; warehouseId?: string;
  taxCode: string; shippingAccount?: string; secret: string; clearingAccount?: string;
}

export async function createConnection(tx: Tx, ctx: Ctx, key: Buffer | null, input: ConnectionInput) {
  await authorize(tx, ctx, 'int.shop.manage', { unitId: input.companyId });
  const c = await company(tx, input.companyId);
  if (!PLATFORMS[input.platform]) throw new ValidationError('the store is shopify or woocommerce');
  let url: URL;
  try { url = new URL(input.shopUrl); } catch { throw new ValidationError('give the store address, like https://myshop.myshopify.com'); }
  if (!['https:', 'http:'].includes(url.protocol)) throw new ValidationError('give the store address, like https://myshop.myshopify.com');
  if (!input.secret || input.secret.trim().length < 16) throw new ValidationError(input.platform === 'shopify'
    ? 'give the webhook signing secret (Settings > Notifications > Webhooks in Shopify, or the app\'s client secret)'
    : 'give the webhook secret set on the WooCommerce webhook (WooCommerce > Settings > Advanced > Webhooks), at least 16 characters');
  const cust = await one(tx, 'SELECT * FROM mdm.parties WHERE (code = $1 OR id::text = $1) AND is_customer', [input.customer]);
  if (!cust) throw new ValidationError(`no customer ${input.customer}: make a customer for the store's buyers first, like "Web sales"`);
  if (cust.status !== 'active') throw new ValidationError(`${cust.name} is ${cust.status}; approve the customer first`);
  const tax = await one(tx, 'SELECT code FROM fin.tax_codes WHERE country_code = $1 AND code = $2 AND active', [c.country_code, input.taxCode]);
  if (!tax) throw new ValidationError(`no tax code ${input.taxCode} for ${c.country_code}`);
  if (input.warehouseId) await warehouse(tx, input.companyId, input.warehouseId);
  if (input.shippingAccount) await resolveAccount(tx, input.companyId, input.shippingAccount);
  // Orders are made in this person's name: they must be able to make them, and record the store's payments.
  for (const p of ['sal.order.manage', 'fin.payment.post', 'fin.invoice.post', 'sal.deliver']) {
    if (!(await decide(tx, ctx.userId!, p, { unitId: input.companyId })).allowed) throw new ForbiddenError(p, {}, 'store orders are made in your name, so you need this permission too');
  }
  const clearing = input.clearingAccount ? (await resolveAccount(tx, input.companyId, input.clearingAccount)).id : await clearingAccount(tx, input.companyId);
  const k = await one(tx, `INSERT INTO int.shop_connections (tenant_id, company_id, platform, name, shop_url, customer_id, warehouse_id, tax_code, shipping_account,
        clearing_account_id, acting_user_id, created_by)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10) RETURNING id`,
  [input.companyId, input.platform, input.name.trim(), url.origin, cust.id, input.warehouseId ?? null, tax.code, input.shippingAccount ?? null, clearing, ctx.userId]);
  await tx.query('INSERT INTO int.shop_secrets (tenant_id, connection_id, sealed_secret) VALUES (app.tenant(), $1, $2)', [k.id, seal(key, input.secret.trim())]);
  return getConnection(tx, ctx, k.id);
}

export async function getConnection(tx: Tx, ctx: Ctx, id: string) {
  const k = await one(tx, `SELECT k.*, p.code AS customer_code, p.name AS customer_name, w.code AS warehouse_code, a.code AS clearing_account, u.email AS acting_user,
        (SELECT count(*)::int FROM int.shop_orders o WHERE o.connection_id = k.id AND o.status = 'needs_attention') AS needs_attention,
        (SELECT max(received_at) FROM int.shop_orders o WHERE o.connection_id = k.id) AS last_order_at
      FROM int.shop_connections k JOIN mdm.parties p ON p.id = k.customer_id JOIN fin.accounts a ON a.id = k.clearing_account_id
      JOIN iam.users u ON u.id = k.acting_user_id LEFT JOIN inv.warehouses w ON w.id = k.warehouse_id WHERE k.id = $1`, [id]);
  if (!k) throw new NotFoundError('store connection');
  await authorize(tx, ctx, 'int.shop.manage', { unitId: k.company_id });
  const tenant = (await one(tx, 'SELECT app.tenant() AS t')).t as string;
  return { ...k, webhook_path: `/v1/shop/${tenant}/${k.id}/orders` };
}

export async function listConnections(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'int.shop.manage', { unitId: companyId });
  const ids = await many(tx, 'SELECT id FROM int.shop_connections WHERE company_id = $1 ORDER BY created_at', [companyId]);
  return Promise.all(ids.map((r) => getConnection(tx, ctx, r.id)));
}

export async function updateConnection(tx: Tx, ctx: Ctx, key: Buffer | null, id: string, input: { active?: boolean; secret?: string; warehouseId?: string | null; taxCode?: string; shippingAccount?: string | null }) {
  const k = await getConnection(tx, ctx, id);
  if (input.secret !== undefined) {
    if (input.secret.trim().length < 16) throw new ValidationError('the webhook secret is at least 16 characters');
    await tx.query('UPDATE int.shop_secrets SET sealed_secret = $2 WHERE connection_id = $1', [id, seal(key, input.secret.trim())]);
  }
  if (input.warehouseId) await warehouse(tx, k.company_id, input.warehouseId);
  if (input.taxCode) {
    const c = await company(tx, k.company_id);
    if (!(await one(tx, 'SELECT 1 FROM fin.tax_codes WHERE country_code = $1 AND code = $2 AND active', [c.country_code, input.taxCode]))) throw new ValidationError(`no tax code ${input.taxCode}`);
  }
  if (input.shippingAccount) await resolveAccount(tx, k.company_id, input.shippingAccount);
  await tx.query(`UPDATE int.shop_connections SET active = coalesce($2, active), warehouse_id = CASE WHEN $3 THEN $4::uuid ELSE warehouse_id END,
      tax_code = coalesce($5, tax_code), shipping_account = CASE WHEN $6 THEN $7 ELSE shipping_account END WHERE id = $1`,
  [id, input.active ?? null, input.warehouseId !== undefined, input.warehouseId ?? null, input.taxCode ?? null, input.shippingAccount !== undefined, input.shippingAccount ?? null]);
  return getConnection(tx, ctx, id);
}

// --- Orders -----------------------------------------------------------------------------------

const actingCtx = (k: Record<string, any>): Ctx => ({ tenantId: k.tenant_id, userId: k.acting_user_id });

/** The sales lines of a store order, or the reasons it cannot be made yet. */
async function linesFor(tx: Tx, k: Record<string, any>, o: StoreOrder, c: Record<string, any>): Promise<{ lines: SalesLineInput[]; problems: string[] }> {
  const problems: string[] = [];
  const rate = Number((await one(tx, 'SELECT rate FROM fin.tax_codes WHERE country_code = $1 AND code = $2', [c.country_code, k.tax_code]))?.rate ?? 0);
  const net = (x: number) => (o.pricesIncludeTax ? x / (1 + rate / 100) : x);
  const r4 = (x: number) => Math.round(x * 10000) / 10000;
  const lines: SalesLineInput[] = [];
  for (const l of o.lines) {
    if (!(l.quantity > 0)) continue;
    if (!l.sku) { problems.push(`"${l.title}" has no SKU in the store: give it the BAATS item code as its SKU`); continue; }
    const item = await one(tx, `SELECT id, code, status, item_type FROM mdm.items WHERE code = $1 OR barcode = $1 ORDER BY (code = $1) DESC LIMIT 1`, [l.sku]);
    if (!item) { problems.push(`SKU ${l.sku} ("${l.title}") is not an item in BAATS`); continue; }
    if (item.status !== 'active') { problems.push(`item ${item.code} is ${item.status}`); continue; }
    if (item.item_type === 'stock' && !k.warehouse_id) { problems.push(`${item.code} is a stock item: choose the warehouse the store ships from`); continue; }
    lines.push({ itemId: item.id, description: l.title || item.code, quantity: l.quantity, unitPrice: r4(net(l.unitPrice)), discount: roundMoney(net(l.discount)), taxCode: k.tax_code });
  }
  for (const s of o.shipping) {
    if (!(s.amount > 0)) continue;
    lines.push({ description: `Shipping: ${s.title}`, quantity: 1, unitPrice: r4(net(s.amount)), taxCode: k.tax_code, account: k.shipping_account ?? undefined });
  }
  if (!lines.length && !problems.length) problems.push('the order has no lines');
  if (o.currency !== c.base_currency) problems.push(`the order is in ${o.currency} and the company's currency is ${c.base_currency}: sell in ${c.base_currency} in the store, or enter this order by hand with its exchange rate`);
  return { lines, problems };
}

/** The buyer's customer record when they are a customer already (by email), else the store's own customer. */
async function customerFor(tx: Tx, k: Record<string, any>, o: StoreOrder): Promise<string> {
  if (o.email) {
    const p = await one(tx, `SELECT id FROM mdm.parties WHERE is_customer AND status = 'active' AND lower(attributes->>'email') = lower($1) ORDER BY code LIMIT 1`, [o.email]);
    if (p) return p.id;
  }
  return k.customer_id;
}

async function recordStorePayment(tx: Tx, k: Record<string, any>, row: Record<string, any>, o: StoreOrder, customerId: string) {
  const p = await recordPayment(tx, actingCtx(k), { companyId: k.company_id, kind: 'receipt', partyId: customerId, date: o.date, bankAccount: k.clearing_account_id,
    currency: o.currency, fxRate: 1, amount: o.total, reference: `${PLATFORMS[k.platform as Platform]} ${o.no}`.slice(0, 80), allocations: [] });
  await tx.query('UPDATE int.shop_orders SET receipt_id = $2, paid = true, updated_at = now() WHERE id = $1', [row.id, p.id]);
  return p;
}

/** Make the sales order (inside a savepoint: what cannot be made leaves nothing behind but the reason). */
async function importOrder(tx: Tx, k: Record<string, any>, row: Record<string, any>, o: StoreOrder) {
  const c = await company(tx, k.company_id);
  const { lines, problems } = await linesFor(tx, k, o, c);
  if (problems.length) {
    await tx.query(`UPDATE int.shop_orders SET status = 'needs_attention', problem = $2, updated_at = now() WHERE id = $1`, [row.id, problems.join('; ')]);
    return;
  }
  await tx.query('SAVEPOINT shop_import');
  try {
    const ctx = actingCtx(k);
    const customerId = await customerFor(tx, k, o);
    const q = await createQuotation(tx, ctx, { companyId: k.company_id, customerId, date: o.date, currency: o.currency, warehouseId: k.warehouse_id ?? undefined,
      notes: `${PLATFORMS[k.platform as Platform]} order ${o.no}: ${o.buyer}${o.email ? `, ${o.email}` : ''}${o.address ? `, ${o.address}` : ''}`.slice(0, 1000), lines });
    const so = await confirmOrder(tx, ctx, q.id);
    const diff = roundMoney(Number(so.gross_total) - o.total);
    const warning = Math.abs(diff) > 0.01 ? `BAATS totals ${Number(so.gross_total)} and the store ${o.total} (${diff > 0 ? '+' : ''}${diff}): check the store's tax settings and discounts` : null;
    await tx.query(`UPDATE int.shop_orders SET status = 'imported', order_id = $2, problem = NULL, warning = $3, updated_at = now() WHERE id = $1`, [row.id, so.id, warning]);
    if (o.paid) await recordStorePayment(tx, k, row, o, customerId);
    await tx.query('RELEASE SAVEPOINT shop_import');
  } catch (err) {
    await tx.query('ROLLBACK TO SAVEPOINT shop_import');
    if (!(err instanceof ValidationError || err instanceof ConflictError || err instanceof ForbiddenError || err instanceof NotFoundError)) throw err;
    await tx.query(`UPDATE int.shop_orders SET status = 'needs_attention', problem = $2, updated_at = now() WHERE id = $1`, [row.id, (err as Error).message.slice(0, 1000)]);
  }
}

/** A store order came in, or changed (paid, cancelled): bring BAATS up to date. Sending the same thing twice changes nothing. */
async function apply(tx: Tx, k: Record<string, any>, o: StoreOrder, payload: unknown) {
  let row = await one(tx, 'SELECT * FROM int.shop_orders WHERE connection_id = $1 AND external_id = $2 FOR UPDATE', [k.id, o.id]);
  if (!row) {
    row = await one(tx, `INSERT INTO int.shop_orders (tenant_id, connection_id, external_id, external_no, status, total, currency, buyer, payload)
        VALUES (app.tenant(), $1, $2, $3, 'needs_attention', $4, $5, $6, $7) RETURNING *`, [k.id, o.id, o.no, o.total, o.currency || 'XXX', o.buyer, JSON.stringify(payload)]);
    if (o.cancelled) {
      await tx.query(`UPDATE int.shop_orders SET status = 'cancelled', problem = NULL WHERE id = $1`, [row.id]);
      return 'cancelled';
    }
    await importOrder(tx, k, row, o);
  } else {
    await tx.query('UPDATE int.shop_orders SET payload = $2, total = $3, buyer = $4, updated_at = now() WHERE id = $1', [row.id, JSON.stringify(payload), o.total, o.buyer]);
    if (o.cancelled && row.status !== 'cancelled') {
      if (row.status === 'imported') await cancelOrder(tx, actingCtx(k), row.order_id);
      const note = row.status === 'fulfilled' ? 'cancelled in the store after it was invoiced: raise a credit note'
        : row.receipt_id ? 'cancelled in the store: the payment taken stays as the customer\'s advance until the refund is recorded' : null;
      await tx.query(`UPDATE int.shop_orders SET status = CASE WHEN status = 'fulfilled' THEN status ELSE 'cancelled' END, warning = coalesce($2, warning), updated_at = now() WHERE id = $1`, [row.id, note]);
    } else if (row.status === 'needs_attention' && !o.cancelled) {
      await importOrder(tx, k, row, o);
    } else if (o.paid && !row.receipt_id && ['imported', 'fulfilled'].includes(row.status)) {
      const so = await one(tx, 'SELECT customer_id FROM sal.orders WHERE id = $1', [row.order_id]);
      await recordStorePayment(tx, k, row, o, so.customer_id);
      if (row.status === 'fulfilled' && row.invoice_id) await settle(tx, k, { ...row, receipt_id: (await one(tx, 'SELECT receipt_id FROM int.shop_orders WHERE id = $1', [row.id])).receipt_id }, o.date);
    }
  }
  return (await one(tx, 'SELECT status FROM int.shop_orders WHERE id = $1', [row.id])).status as string;
}

/** The store's webhook. The connection's secret checks the signature before anything is read. */
export async function receive(db: Db, key: Buffer | null, tenantId: string, connectionId: string, headers: Record<string, string | undefined>, raw: string) {
  if (!/^[0-9a-f-]{36}$/.test(tenantId) || !/^[0-9a-f-]{36}$/.test(connectionId)) throw new NotFoundError('store connection');
  const outcome = await db.withTenant({ tenantId, userId: null }, async (tx) => {
    const k = await one(tx, `SELECT k.*, s.sealed_secret FROM int.shop_connections k JOIN int.shop_secrets s ON s.connection_id = k.id WHERE k.id = $1`, [connectionId]);
    if (!k) return { notFound: true } as const;
    const platform = k.platform as Platform;
    const signature = platform === 'shopify' ? headers['x-shopify-hmac-sha256'] : headers['x-wc-webhook-signature'];
    const topic = String((platform === 'shopify' ? headers['x-shopify-topic'] : headers['x-wc-webhook-topic']) ?? '');
    // WooCommerce checks a new webhook with an unsigned "webhook_id=<n>" form post.
    if (platform === 'woocommerce' && !signature && /^webhook_id=\d+$/.test(raw.trim())) return { body: { received: true, ping: true } };
    if (!signature || !verifyStoreSignature(signature, raw, open(key, k.sealed_secret) as string)) return { badSignature: true } as const;
    if (!k.active) return { body: { received: true, handled: false, reason: 'the connection is switched off' } };
    if (!/^orders?[/.](create|created|updated|paid|cancelled|fulfilled|edited)$/.test(topic)) return { body: { received: true, handled: false, topic } };
    let payload: any;
    try { payload = JSON.parse(raw); } catch { return { badJson: true } as const; }
    const o = platform === 'shopify' ? fromShopify(payload) : fromWoo(payload);
    if (!o.id || o.id === 'undefined') return { badJson: true } as const;
    return { body: { received: true, handled: true, status: await apply(tx, k, o, payload) } };
  });
  if ('notFound' in outcome) throw new NotFoundError('store connection');
  if ('badSignature' in outcome) throw new ValidationError('the store\'s signature does not match: check the webhook secret');
  if ('badJson' in outcome) throw new ValidationError('not an order');
  return outcome.body;
}

export async function listOrders(tx: Tx, ctx: Ctx, companyId: string, f: { status?: string; connectionId?: string } = {}) {
  await authorize(tx, ctx, 'int.shop.manage', { unitId: companyId });
  return many(tx, `SELECT o.id, o.connection_id, k.name AS store, k.platform, o.external_no, o.status, o.paid, o.total::float AS total, o.currency, o.buyer, o.problem, o.warning,
        so.no AS order_no, so.status AS order_status, p.no AS receipt_no, i.no AS invoice_no, o.received_at, o.updated_at
      FROM int.shop_orders o JOIN int.shop_connections k ON k.id = o.connection_id LEFT JOIN sal.orders so ON so.id = o.order_id
      LEFT JOIN fin.payments p ON p.id = o.receipt_id LEFT JOIN fin.invoices i ON i.id = o.invoice_id
     WHERE k.company_id = $1 AND ($2::text IS NULL OR o.status = $2) AND ($3::uuid IS NULL OR o.connection_id = $3)
     ORDER BY o.received_at DESC LIMIT 300`, [companyId, f.status ?? null, f.connectionId ?? null]);
}

async function orderRow(tx: Tx, ctx: Ctx, id: string) {
  const row = await one(tx, 'SELECT * FROM int.shop_orders WHERE id = $1 FOR UPDATE', [id]);
  if (!row) throw new NotFoundError('store order');
  const k = await one(tx, 'SELECT * FROM int.shop_connections WHERE id = $1', [row.connection_id]);
  await authorize(tx, ctx, 'int.shop.manage', { unitId: k.company_id });
  return { row, k };
}

/** Try a waiting order again, after the item, warehouse or currency was fixed. */
export async function retryOrder(tx: Tx, ctx: Ctx, id: string) {
  const { row, k } = await orderRow(tx, ctx, id);
  if (row.status !== 'needs_attention') throw new ConflictError(`the order is ${row.status}`);
  const o = k.platform === 'shopify' ? fromShopify(row.payload) : fromWoo(row.payload);
  await importOrder(tx, k, row, o);
  return one(tx, 'SELECT id, status, problem, warning, order_id, receipt_id FROM int.shop_orders WHERE id = $1', [id]);
}

/** Set the store's payment against the invoice, as far as both go. */
async function settle(tx: Tx, k: Record<string, any>, row: Record<string, any>, date: string) {
  if (!row.receipt_id || !row.invoice_id) return;
  const p = await one(tx, `SELECT p.amount - coalesce((SELECT sum(amount) FROM fin.allocations a WHERE a.payment_id = p.id), 0) AS free FROM fin.payments p WHERE p.id = $1`, [row.receipt_id]);
  const amount = roundMoney(Math.min(Number(p.free), await outstanding(tx, row.invoice_id)));
  if (amount > 0.0005) await allocateAdvance(tx, actingCtx(k), { paymentId: row.receipt_id, invoiceId: row.invoice_id, amount, date });
}

/** Ship and invoice: deliver what is still to go, post the invoice, and set the store's payment against it. */
export async function fulfilOrder(tx: Tx, ctx: Ctx, id: string, input: { date: string }) {
  const { row, k } = await orderRow(tx, ctx, id);
  if (row.status !== 'imported') throw new ConflictError(`the order is ${row.status}`);
  const ctxk = actingCtx(k);
  const hasStock = await one(tx, `SELECT 1 FROM sal.order_lines l JOIN mdm.items i ON i.id = l.item_id WHERE l.order_id = $1 AND i.item_type = 'stock'
      AND l.quantity > coalesce((SELECT sum(d.quantity) FROM sal.delivery_lines d WHERE d.order_line_id = l.id), 0)`, [row.order_id]);
  if (hasStock) await deliver(tx, ctxk, row.order_id, { date: input.date });
  const inv = await invoiceOrder(tx, ctxk, row.order_id, { date: input.date });
  await postInvoice(tx, ctxk, inv.id);
  await tx.query(`UPDATE int.shop_orders SET status = 'fulfilled', invoice_id = $2, updated_at = now() WHERE id = $1`, [id, inv.id]);
  await settle(tx, k, { ...row, invoice_id: inv.id }, input.date);
  const done = await one(tx, `SELECT o.id, o.status, i.no AS invoice_no, i.gross_total::float AS invoice_total FROM int.shop_orders o JOIN fin.invoices i ON i.id = o.invoice_id WHERE o.id = $1`, [id]);
  return { ...done, outstanding: await outstanding(tx, inv.id) };
}
