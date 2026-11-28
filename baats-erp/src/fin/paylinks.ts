import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Db, type Tx } from '../core/db.ts';
import { authorize } from '../iam/authz.ts';
import { open, seal } from '../ai/secrets.ts';
import { company, resolveAccount } from './ledger.ts';
import { outstanding, recordPayment } from './documents.ts';

/**
 * Card payments for sales invoices through a payment gateway: Stripe Checkout,
 * PayTabs (the hosted payment page, in the UAE, Saudi Arabia, Oman, Jordan, Egypt
 * and Iraq) or Network International N-Genius (the hosted payment page, across the
 * GCC). A link is the gateway's payment page for what is still owed on the
 * invoice. When the customer has paid, BAATS records the receipt against the
 * invoice into a card clearing account (1040); the gateway's payout, net of its
 * fees, then arrives in the bank and is reconciled against that account. Payment
 * is confirmed by asking the gateway, either when its signed notice arrives or by
 * the regular check, so it works on a computer the gateway cannot reach too.
 */

export type Provider = 'stripe' | 'paytabs' | 'ngenius';
export const PROVIDERS: Record<Provider, string> = { stripe: 'Stripe', paytabs: 'PayTabs', ngenius: 'Network International (N-Genius)' };

export interface PayOptions {
  secretKey: Buffer | null;
  fetchImpl?: typeof fetch;
  /** For tests: where the gateways' APIs are. */
  stripeBase?: string; paytabsBase?: string; ngeniusBase?: string;
  now?: () => Date;
}
const STRIPE = 'https://api.stripe.com';
/** PayTabs answers on a host per region of the merchant's account. */
export const PAYTABS_REGIONS: Record<string, string> = {
  ARE: 'https://secure.paytabs.com', SAU: 'https://secure.paytabs.sa', OMN: 'https://secure-oman.paytabs.com',
  JOR: 'https://secure-jordan.paytabs.com', EGY: 'https://secure-egypt.paytabs.com', IRQ: 'https://secure-iraq.paytabs.com', GLOBAL: 'https://secure-global.paytabs.com',
};
const NGENIUS = { sandbox: 'https://api-gateway.sandbox.ngenius-payments.com', live: 'https://api-gateway.ngenius-payments.com' };
const LINK_HOURS = 23;
/** Stripe's currencies with three decimals take amounts in thousandths ending in 0. */
const THREE_DECIMALS = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);
const ZERO_DECIMALS = new Set(['JPY', 'KRW', 'VND', 'XOF', 'XAF', 'CLP', 'PYG', 'UGX', 'RWF']);

export function minorUnits(amount: number, currency: string): number {
  if (ZERO_DECIMALS.has(currency)) return Math.round(amount);
  if (THREE_DECIMALS.has(currency)) return Math.round(amount * 100) * 10;
  return Math.round(amount * 100);
}
/** ISO 4217 minor units, as N-Genius takes them (thousandths for the three-decimal dinars and rials). */
export function isoMinorUnits(amount: number, currency: string): number {
  if (ZERO_DECIMALS.has(currency)) return Math.round(amount);
  if (THREE_DECIMALS.has(currency)) return Math.round(amount * 1000);
  return Math.round(amount * 100);
}
const decimals = (currency: string) => (ZERO_DECIMALS.has(currency) ? 0 : THREE_DECIMALS.has(currency) ? 3 : 2);

async function call(opts: PayOptions, who: string, url: string, init: { method: string; headers: Record<string, string>; body?: string }) {
  const r = await (opts.fetchImpl ?? fetch)(url, { ...init, signal: AbortSignal.timeout(20_000), redirect: 'error' });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new ValidationError(`${who} refused: ${String(body?.error?.message ?? body?.message ?? body?.errors?.[0]?.message ?? r.status).slice(0, 300)}`);
  return body;
}

async function stripe(opts: PayOptions, key: string, method: 'GET' | 'POST', path: string, form?: Record<string, string>) {
  return call(opts, 'Stripe', `${opts.stripeBase ?? STRIPE}${path}`, {
    method, headers: { authorization: `Bearer ${key}`, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), 'stripe-version': '2024-06-20' },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
}

/** A gateway as stored: the provider, its settings and the opened key. */
interface Gw { provider: Provider; key: string; settings: Record<string, any>; clearing_account_id: string; active: boolean; [k: string]: any }

const paytabsBase = (opts: PayOptions, g: Gw) => opts.paytabsBase ?? PAYTABS_REGIONS[g.settings.region] ?? PAYTABS_REGIONS.GLOBAL;
async function paytabs(opts: PayOptions, g: Gw, path: string, body: Record<string, unknown>) {
  const r = await call(opts, 'PayTabs', `${paytabsBase(opts, g)}${path}`, {
    method: 'POST', headers: { authorization: g.key, 'content-type': 'application/json' }, body: JSON.stringify({ profile_id: Number(g.settings.profileId), ...body }),
  });
  if (r?.code && r?.message && !r.tran_ref) throw new ValidationError(`PayTabs refused: ${String(r.message).slice(0, 300)}`);
  return r;
}

const ngeniusBase = (opts: PayOptions, g: Gw) => opts.ngeniusBase ?? NGENIUS[g.settings.environment === 'live' ? 'live' : 'sandbox'];
async function ngeniusToken(opts: PayOptions, g: Gw): Promise<string> {
  const r = await call(opts, 'N-Genius', `${ngeniusBase(opts, g)}/identity/auth/access-token`, {
    method: 'POST', headers: { authorization: `Basic ${g.key}`, 'content-type': 'application/vnd.ni-identity.v1+json', accept: 'application/vnd.ni-identity.v1+json' },
  });
  if (typeof r.access_token !== 'string') throw new ValidationError('N-Genius did not give an access token: check the API key');
  return r.access_token;
}
async function ngenius(opts: PayOptions, g: Gw, method: 'GET' | 'POST', path: string, body?: unknown) {
  const token = await ngeniusToken(opts, g);
  return call(opts, 'N-Genius', `${ngeniusBase(opts, g)}/transactions/outlets/${encodeURIComponent(g.settings.outletRef)}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.ni-payment.v2+json', ...(body ? { 'content-type': 'application/vnd.ni-payment.v2+json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

/** What a gateway says about a payment page. */
interface PageState { state: 'paid' | 'expired' | 'open'; amount?: number; currency?: string; reference?: string; createdMs?: number }

interface NewPage { amount: number; currency: string; title: string; invoiceId: string; invoiceNo: string; email?: string; returnUrl: string; noticeUrl?: string; expires: number; cartId: string }

const ADAPTERS: Record<Provider, {
  check: (opts: PayOptions, g: Gw) => Promise<void>;
  create: (opts: PayOptions, g: Gw, p: NewPage) => Promise<{ ref: string; url: string }>;
  status: (opts: PayOptions, g: Gw, ref: string) => Promise<PageState>;
  expire: (opts: PayOptions, g: Gw, ref: string) => Promise<void>;
}> = {
  stripe: {
    check: async (opts, g) => { await stripe(opts, g.key, 'GET', '/v1/balance'); },
    create: async (opts, g, p) => {
      const s = await stripe(opts, g.key, 'POST', '/v1/checkout/sessions', {
        mode: 'payment',
        'line_items[0][quantity]': '1',
        'line_items[0][price_data][currency]': p.currency.toLowerCase(),
        'line_items[0][price_data][unit_amount]': String(minorUnits(p.amount, p.currency)),
        'line_items[0][price_data][product_data][name]': p.title,
        client_reference_id: p.invoiceId,
        'metadata[baats_invoice]': p.invoiceNo,
        'metadata[baats_invoice_id]': p.invoiceId,
        'payment_intent_data[description]': p.title,
        ...(p.email ? { customer_email: p.email } : {}),
        expires_at: String(p.expires),
        success_url: `${p.returnUrl}${p.returnUrl.includes('?') ? '&' : '?'}paid=${encodeURIComponent(p.invoiceNo)}`,
        cancel_url: p.returnUrl,
      });
      if (typeof s.id !== 'string' || typeof s.url !== 'string') throw new ValidationError('Stripe did not return a payment page');
      return { ref: s.id, url: s.url };
    },
    status: async (opts, g, ref) => {
      const s = await stripe(opts, g.key, 'GET', `/v1/checkout/sessions/${encodeURIComponent(ref)}`);
      if (s.payment_status === 'paid' && s.status === 'complete') {
        const cur = String(s.currency).toUpperCase();
        // Back from Stripe's minor units.
        const amount = Number(s.amount_total) / (ZERO_DECIMALS.has(cur) ? 1 : THREE_DECIMALS.has(cur) ? 1000 : 100);
        return { state: 'paid', amount, currency: cur, reference: String(s.payment_intent ?? s.id), createdMs: (s.created ?? Date.now() / 1000) * 1000 };
      }
      return { state: s.status === 'expired' ? 'expired' : 'open' };
    },
    expire: async (opts, g, ref) => {
      try { await stripe(opts, g.key, 'POST', `/v1/checkout/sessions/${encodeURIComponent(ref)}/expire`); } catch { /* already expired or paid; the check finds out */ }
    },
  },
  paytabs: {
    // PayTabs has no call that only checks a key: asking about a payment that does not exist answers "not found" to a good key.
    check: async (opts, g) => {
      const bad = (m: string) => /authenticat|server key|profile/i.test(m);
      let r: any;
      try { r = await call(opts, 'PayTabs', `${paytabsBase(opts, g)}/payment/query`, { method: 'POST', headers: { authorization: g.key, 'content-type': 'application/json' },
        body: JSON.stringify({ profile_id: Number(g.settings.profileId), tran_ref: 'TST0000000000000' }) }); } catch (e) { if (bad((e as Error).message)) throw e; return; }
      if (r?.message && bad(String(r.message))) throw new ValidationError(`PayTabs refused: ${r.message}`);
    },
    create: async (opts, g, p) => {
      if (!p.noticeUrl) throw new ValidationError('PayTabs needs the address of this server for its notice');
      const r = await paytabs(opts, g, '/payment/request', {
        tran_type: 'sale', tran_class: 'ecom', cart_id: p.cartId, cart_description: p.title, cart_currency: p.currency,
        cart_amount: Number(p.amount.toFixed(decimals(p.currency))), callback: p.noticeUrl,
        return: `${p.returnUrl}${p.returnUrl.includes('?') ? '&' : '?'}paid=${encodeURIComponent(p.invoiceNo)}`,
        hide_shipping: true, ...(p.email ? { customer_details: { email: p.email } } : {}),
      });
      if (typeof r.tran_ref !== 'string' || typeof r.redirect_url !== 'string') throw new ValidationError('PayTabs did not return a payment page');
      return { ref: r.tran_ref, url: r.redirect_url };
    },
    status: async (opts, g, ref) => {
      const r = await paytabs(opts, g, '/payment/query', { tran_ref: ref });
      const st = r?.payment_result?.response_status;
      // A authorised (a sale is captured with it); D declined, E error, V voided: the customer can try again until the page expires.
      if (st === 'A' && r.tran_type?.toLowerCase?.() !== 'auth') {
        return { state: 'paid', amount: Number(r.cart_amount), currency: String(r.cart_currency).toUpperCase(), reference: String(r.tran_ref),
          createdMs: r.payment_result?.transaction_time ? Date.parse(r.payment_result.transaction_time) : Date.now() };
      }
      return { state: 'open' };
    },
    expire: async () => { /* a PayTabs page cannot be withdrawn: it lapses by itself, and a payment after cancelling is still found by the check */ },
  },
  ngenius: {
    check: async (opts, g) => { await ngeniusToken(opts, g); },
    create: async (opts, g, p) => {
      const r = await ngenius(opts, g, 'POST', '/orders', {
        action: 'PURCHASE', amount: { currencyCode: p.currency, value: isoMinorUnits(p.amount, p.currency) },
        merchantOrderReference: p.cartId, ...(p.email ? { emailAddress: p.email } : {}),
        merchantAttributes: { redirectUrl: `${p.returnUrl}${p.returnUrl.includes('?') ? '&' : '?'}paid=${encodeURIComponent(p.invoiceNo)}`, cancelUrl: p.returnUrl, skipConfirmationPage: true },
      });
      const url = r?._links?.payment?.href;
      if (typeof r.reference !== 'string' || typeof url !== 'string') throw new ValidationError('N-Genius did not return a payment page');
      return { ref: r.reference, url };
    },
    status: async (opts, g, ref) => {
      const r = await ngenius(opts, g, 'GET', `/orders/${encodeURIComponent(ref)}`);
      const pay = (r?._embedded?.payment ?? []).find((x: any) => ['PURCHASED', 'CAPTURED'].includes(x?.state));
      if (pay) {
        const cur = String(r.amount?.currencyCode).toUpperCase();
        return { state: 'paid', amount: Number(r.amount?.value) / 10 ** decimals(cur), currency: cur, reference: String(pay.reference ?? pay._id ?? ref),
          createdMs: Date.parse(pay.updateDateTime ?? r.createDateTime ?? '') || Date.now() };
      }
      return { state: 'open' };
    },
    expire: async () => { /* an N-Genius order page cannot be withdrawn by API; a later payment is still found by the check */ },
  },
};

// --- Gateway set-up ------------------------------------------------------------------------

/** The card clearing account (1040), made under the bank's heading if the chart has none. */
async function clearingAccount(tx: Tx, companyId: string): Promise<string> {
  const existing = await one(tx, `SELECT id FROM fin.accounts WHERE company_id = $1 AND code = '1040'`, [companyId]);
  if (existing) return existing.id;
  const bank = await one(tx, `SELECT parent_id FROM fin.accounts WHERE company_id = $1 AND system_role = 'bank'`, [companyId]);
  const a = await one(tx, `INSERT INTO fin.accounts (tenant_id, company_id, code, name, type, parent_id)
      VALUES (app.tenant(), $1, '1040', 'Card Payments Clearing', 'asset', $2) RETURNING id`, [companyId, bank?.parent_id ?? null]);
  return a.id;
}

export async function getGateway(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'fin.payment.link', { unitId: companyId });
  return (await one(tx, `SELECT g.provider, g.live, g.active, g.settings, g.updated_at, a.code AS clearing_account, s.sealed_webhook IS NOT NULL AS has_webhook_secret
      FROM int.payment_gateways g JOIN fin.accounts a ON a.id = g.clearing_account_id LEFT JOIN int.payment_gateway_secrets s ON s.company_id = g.company_id
      WHERE g.company_id = $1`, [companyId])) ?? null;
}

export interface GatewayInput {
  provider?: Provider; secretKey?: string; webhookSecret?: string; active?: boolean; clearingAccount?: string;
  /** PayTabs: the profile id and the region of the account. */
  profileId?: string; region?: string;
  /** N-Genius: the outlet reference and sandbox or live. */
  outletRef?: string; environment?: 'sandbox' | 'live';
}

/** What each gateway needs, checked before anything is asked of it. */
function checkInput(provider: Provider, key: string | undefined, input: GatewayInput, settings: Record<string, any>) {
  if (provider === 'stripe') {
    if (key && !/^(sk|rk)_(live|test)_[A-Za-z0-9]{10,}$/.test(key)) throw new ValidationError('a Stripe secret key starts with sk_live_ or sk_test_ (or rk_live_ / rk_test_ for a restricted key)');
    if (input.webhookSecret && !/^whsec_[A-Za-z0-9+/=]{10,}$/.test(input.webhookSecret.trim())) throw new ValidationError('a Stripe webhook signing secret starts with whsec_');
    return { settings: {}, live: key ? key.includes('_live_') : undefined };
  }
  if (provider === 'paytabs') {
    const profileId = String(input.profileId ?? settings.profileId ?? '').trim(), region = String(input.region ?? settings.region ?? '').toUpperCase();
    if (!/^\d{3,10}$/.test(profileId)) throw new ValidationError('give the PayTabs profile id (the number shown in the PayTabs dashboard)');
    if (!PAYTABS_REGIONS[region]) throw new ValidationError(`the PayTabs region is one of ${Object.keys(PAYTABS_REGIONS).join(', ')}`);
    if (key && !/^S[A-Z0-9]{9}-[A-Z0-9]{10}-[A-Z0-9]{10}$/.test(key)) throw new ValidationError('a PayTabs server key looks like SXXXXXXXXX-XXXXXXXXXX-XXXXXXXXXX');
    if (input.webhookSecret) throw new ValidationError('PayTabs signs its notices with the server key; there is no separate webhook secret');
    // Test and live profiles share one host; a test profile is marked so in PayTabs, not in the key.
    return { settings: { profileId, region }, live: undefined };
  }
  const outletRef = String(input.outletRef ?? settings.outletRef ?? '').trim().toLowerCase(), environment = input.environment ?? settings.environment;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(outletRef)) throw new ValidationError('give the N-Genius outlet reference (a UUID, under Settings > Organisational hierarchy)');
  if (environment !== 'sandbox' && environment !== 'live') throw new ValidationError('say whether the N-Genius account is the sandbox or live');
  if (key && !/^[A-Za-z0-9+/=]{20,}$/.test(key)) throw new ValidationError('an N-Genius API key is the long base64 key from Settings > Integrations > Service accounts');
  if (input.webhookSecret && input.webhookSecret.trim().length < 16) throw new ValidationError('the N-Genius webhook header value must be at least 16 characters');
  return { settings: { outletRef, environment }, live: environment === 'live' };
}

export async function setGateway(tx: Tx, ctx: Ctx, opts: PayOptions, companyId: string, input: GatewayInput) {
  await authorize(tx, ctx, 'fin.payment.link', { unitId: companyId });
  await company(tx, companyId);
  const existing = await one(tx, 'SELECT * FROM int.payment_gateways WHERE company_id = $1', [companyId]);
  const provider: Provider = input.provider ?? existing?.provider ?? 'stripe';
  if (!PROVIDERS[provider]) throw new ValidationError(`the gateway is one of ${Object.keys(PROVIDERS).join(', ')}`);
  const switching = !!existing && existing.provider !== provider;
  if (switching && await one(tx, `SELECT 1 FROM fin.payment_links WHERE company_id = $1 AND status = 'open'`, [companyId])) {
    throw new ConflictError(`payment links through ${PROVIDERS[existing.provider as Provider]} are still open: wait for them, or cancel them, before changing the gateway`);
  }
  const key = input.secretKey?.trim();
  if ((!existing || switching) && !key) throw new ValidationError(provider === 'stripe' ? 'give the Stripe secret key (it starts with sk_live_ or sk_test_, or rk_ for a restricted key)'
    : provider === 'paytabs' ? 'give the PayTabs server key' : 'give the N-Genius API key');
  const checked = checkInput(provider, key, input, switching ? {} : existing?.settings ?? {});
  const g: Gw = { provider, key: key ?? (await gatewayKey(tx, opts, companyId)).key, settings: checked.settings, clearing_account_id: '', active: true };
  // The key works, now rather than at the first link.
  if (key || switching || JSON.stringify(checked.settings) !== JSON.stringify(existing?.settings ?? {})) await ADAPTERS[provider].check(opts, g);
  const clearing = input.clearingAccount ? (await resolveAccount(tx, companyId, input.clearingAccount)).id : existing?.clearing_account_id ?? await clearingAccount(tx, companyId);
  const live = checked.live ?? (switching ? false : existing?.live ?? false);
  await tx.query(`INSERT INTO int.payment_gateways (tenant_id, company_id, provider, settings, clearing_account_id, live, active, updated_by)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (company_id) DO UPDATE SET provider = EXCLUDED.provider, settings = EXCLUDED.settings, clearing_account_id = EXCLUDED.clearing_account_id,
        live = EXCLUDED.live, active = EXCLUDED.active, updated_by = EXCLUDED.updated_by, updated_at = now()`,
  [companyId, provider, JSON.stringify(checked.settings), clearing, live, input.active ?? true, ctx.userId]);
  if (key || input.webhookSecret || switching) {
    // A new gateway's notices are checked with its own secret, never the last one's.
    const webhook = input.webhookSecret ? seal(opts.secretKey, input.webhookSecret.trim()) : null;
    await tx.query(`INSERT INTO int.payment_gateway_secrets (tenant_id, company_id, sealed_key, sealed_webhook) VALUES (app.tenant(), $1, $2, $3)
        ON CONFLICT (company_id) DO UPDATE SET sealed_key = coalesce($2, int.payment_gateway_secrets.sealed_key),
          sealed_webhook = CASE WHEN $4 THEN $3 ELSE coalesce($3, int.payment_gateway_secrets.sealed_webhook) END`,
    [companyId, key ? seal(opts.secretKey, key) : null, webhook, switching]);
  }
  return getGateway(tx, ctx, companyId);
}

async function gatewayKey(tx: Tx, opts: PayOptions, companyId: string): Promise<Gw> {
  const g = await one(tx, `SELECT g.*, s.sealed_key, s.sealed_webhook FROM int.payment_gateways g JOIN int.payment_gateway_secrets s ON s.company_id = g.company_id WHERE g.company_id = $1`, [companyId]);
  if (!g) throw new ValidationError('card payments are not set up for this company');
  return { ...g, settings: g.settings ?? {}, key: open(opts.secretKey, g.sealed_key) as string };
}

// --- Links ---------------------------------------------------------------------------------

/** The gateway's payment page for what is still owed on a posted sales invoice. */
export async function createLink(tx: Tx, ctx: Ctx, opts: PayOptions, invoiceId: string, input: { returnUrl: string; noticeBase?: string }) {
  const inv = await one(tx, `SELECT i.*, p.name AS party_name, p.attributes->>'email' AS email FROM fin.invoices i JOIN mdm.parties p ON p.id = i.party_id WHERE i.id = $1 FOR UPDATE OF i`, [invoiceId]);
  if (!inv) throw new NotFoundError('invoice');
  await authorize(tx, ctx, 'fin.payment.link', { unitId: inv.company_id });
  // The receipt is recorded in this person's name when the customer pays.
  await authorize(tx, ctx, 'fin.payment.post', { unitId: inv.company_id, attrs: { kind: 'receipt' } });
  if (inv.kind !== 'sales_invoice' || inv.status !== 'posted') throw new ValidationError('a payment link is for a posted sales invoice');
  if (!/^https?:\/\/[^\s]+$/.test(input.returnUrl)) throw new ValidationError('returnUrl must be an address');
  const g = await gatewayKey(tx, opts, inv.company_id);
  if (!g.active) throw new ValidationError('card payments are switched off for this company');
  const due = await outstanding(tx, invoiceId);
  if (!(due > 0.0005)) throw new ConflictError(`${inv.no} is already paid`);
  const current = await one(tx, `SELECT * FROM fin.payment_links WHERE invoice_id = $1 AND status = 'open'`, [invoiceId]);
  if (current) {
    if (current.provider === g.provider && new Date(current.expires_at) > new Date() && Math.abs(Number(current.amount) - due) < 0.0005) return current;
    // Paid in the meantime: record it rather than make a second page.
    const r = await confirmLink(tx, opts, current, current.created_by ?? ctx.userId!);
    if (r.status === 'paid') throw new ConflictError(`the customer has just paid ${inv.no} through the open link; the receipt ${r.receiptNo} is recorded`);
    if (current.provider === g.provider) await ADAPTERS[g.provider].expire(opts, g, current.provider_ref);
    await tx.query(`UPDATE fin.payment_links SET status = 'expired' WHERE id = $1 AND status = 'open'`, [current.id]);
  }
  const c = await company(tx, inv.company_id);
  const expires = Math.floor(Date.now() / 1000) + LINK_HOURS * 3600;
  const page = await ADAPTERS[g.provider].create(opts, g, {
    amount: due, currency: inv.currency, title: `${c.legal_name}: invoice ${inv.no}`.slice(0, 250), invoiceId: inv.id, invoiceNo: inv.no,
    email: inv.email ?? undefined, returnUrl: input.returnUrl, expires,
    noticeUrl: input.noticeBase ? `${input.noticeBase.replace(/\/$/, '')}/v1/pay/${g.provider}/notice` : undefined,
    cartId: `${inv.no}-${randomBytes(4).toString('hex')}`,
  });
  return one(tx, `INSERT INTO fin.payment_links (tenant_id, company_id, invoice_id, provider, provider_ref, url, amount, currency, expires_at, created_by)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, to_timestamp($8), $9) RETURNING *`,
  [inv.company_id, inv.id, g.provider, page.ref, page.url, due, inv.currency, expires, ctx.userId]);
}

export async function listLinks(tx: Tx, ctx: Ctx, companyId: string, invoiceId?: string) {
  await authorize(tx, ctx, 'fin.report.read', { unitId: companyId });
  return many(tx, `SELECT l.id, l.invoice_id, i.no AS invoice_no, l.provider, l.url, l.amount::float AS amount, l.currency, l.status, l.expires_at, l.paid_at, p.no AS receipt_no, l.created_at
      FROM fin.payment_links l JOIN fin.invoices i ON i.id = l.invoice_id LEFT JOIN fin.payments p ON p.id = l.payment_id
      WHERE l.company_id = $1 AND ($2::uuid IS NULL OR l.invoice_id = $2) ORDER BY l.created_at DESC LIMIT 200`, [companyId, invoiceId ?? null]);
}

export async function cancelLink(tx: Tx, ctx: Ctx, opts: PayOptions, id: string) {
  const l = await one(tx, 'SELECT * FROM fin.payment_links WHERE id = $1 FOR UPDATE', [id]);
  if (!l) throw new NotFoundError('payment link');
  await authorize(tx, ctx, 'fin.payment.link', { unitId: l.company_id });
  if (l.status !== 'open') throw new ConflictError(`this link is ${l.status}`);
  const r = await confirmLink(tx, opts, l, ctx.userId!);
  if (r.status === 'paid') throw new ConflictError('the customer has already paid this link; the receipt is recorded');
  const g = await gatewayKey(tx, opts, l.company_id);
  if (g.provider === l.provider) await ADAPTERS[g.provider].expire(opts, g, l.provider_ref);
  await tx.query(`UPDATE fin.payment_links SET status = 'cancelled' WHERE id = $1`, [id]);
  return { id, status: 'cancelled' };
}

/**
 * Ask the gateway about an open link. Paid: record the receipt (as the person who
 * made the link) and allocate it to the invoice. Expired: mark it so.
 */
async function confirmLink(tx: Tx, opts: PayOptions, l: Record<string, any>, actorId: string): Promise<{ status: string; receiptNo?: string }> {
  if (l.status !== 'open') return { status: l.status };
  const g = await gatewayKey(tx, opts, l.company_id);
  if (g.provider !== l.provider) throw new ValidationError(`this link was made through ${PROVIDERS[l.provider as Provider] ?? l.provider}, and the company now uses ${PROVIDERS[g.provider]}`);
  const s = await ADAPTERS[g.provider].status(opts, g, l.provider_ref);
  if (s.state === 'paid') {
    if (Math.abs((s.amount ?? 0) - Number(l.amount)) > 0.0005 || s.currency !== l.currency) {
      throw new ValidationError(`${PROVIDERS[g.provider]} reports ${s.amount} ${s.currency} for a link of ${Number(l.amount)} ${l.currency}; check it with the gateway`);
    }
    const inv = await one(tx, 'SELECT * FROM fin.invoices WHERE id = $1', [l.invoice_id]);
    const due = await outstanding(tx, l.invoice_id);
    const amount = Number(l.amount);
    // Paid by card after part was paid another way: the card amount still goes in; any excess stays as the customer's advance.
    const allocate = Math.min(amount, due);
    const ctx = { tenantId: l.tenant_id, userId: actorId };
    const p = await recordPayment(tx, ctx, { companyId: l.company_id, kind: 'receipt', partyId: inv.party_id, date: new Date(s.createdMs ?? Date.now()).toISOString().slice(0, 10),
      bankAccount: g.clearing_account_id, currency: l.currency, fxRate: Number(inv.fx_rate), amount, reference: `Card ${String(s.reference ?? l.provider_ref).slice(0, 60)}`,
      allocations: allocate > 0.0005 ? [{ invoiceId: inv.id, amount: allocate }] : [] });
    await tx.query(`UPDATE fin.payment_links SET status = 'paid', paid_at = now(), payment_id = $2 WHERE id = $1`, [l.id, p.id]);
    return { status: 'paid', receiptNo: p.no };
  }
  if (s.state === 'expired' || new Date(l.expires_at).getTime() < Date.now() - 3_600_000) {
    await tx.query(`UPDATE fin.payment_links SET status = 'expired' WHERE id = $1`, [l.id]);
    return { status: 'expired' };
  }
  return { status: 'open' };
}

/** Check one link now (the person pressed "Check payment"). */
export async function checkLink(tx: Tx, ctx: Ctx, opts: PayOptions, id: string) {
  const l = await one(tx, 'SELECT * FROM fin.payment_links WHERE id = $1 FOR UPDATE', [id]);
  if (!l) throw new NotFoundError('payment link');
  await authorize(tx, ctx, 'fin.payment.link', { unitId: l.company_id });
  return confirmLink(tx, opts, l, l.created_by ?? ctx.userId!);
}

/** The background check: every open link of every tenant. */
export async function checkOpenLinks(db: Db, opts: PayOptions): Promise<number> {
  const tenants = await db.withTenant({ tenantId: '00000000-0000-0000-0000-000000000000', userId: null },
    async (tx) => (await tx.query('SELECT fin.open_payment_link_tenants() AS id')).rows.map((r) => r.id as string));
  let paid = 0;
  for (const tenantId of tenants) {
    const ids = await db.withTenant({ tenantId, userId: null }, async (tx) => (await many(tx, `SELECT id FROM fin.payment_links WHERE status = 'open'`)).map((r) => r.id as string));
    for (const id of ids) {
      try {
        const r = await db.withTenant({ tenantId, userId: null }, async (tx) => {
          const l = await one(tx, `SELECT * FROM fin.payment_links WHERE id = $1 AND status = 'open' FOR UPDATE SKIP LOCKED`, [id]);
          return l ? confirmLink(tx, opts, l, l.created_by) : { status: 'busy' };
        });
        if (r.status === 'paid') paid++;
      } catch { /* tried again at the next check */ }
    }
  }
  return paid;
}

/** Stripe-Signature: t=<unix time>,v1=<HMAC-SHA256 of "t.body" with the webhook secret>; at most five minutes old. */
export function verifyStripeSignature(header: string, body: string, secret: string, now = Date.now()): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=').map((x) => x.trim())).filter((p) => p.length === 2)) as Record<string, string>;
  const sigs = header.split(',').filter((p) => p.trim().startsWith('v1=')).map((p) => p.trim().slice(3));
  const t = Number(parts.t);
  if (!t || Math.abs(now / 1000 - t) > 300 || !sigs.length) return false;
  const expect = createHmac('sha256', secret).update(`${t}.${body}`).digest();
  return sigs.some((s) => { const b = Buffer.from(s, 'hex'); return b.length === expect.length && timingSafeEqual(b, expect); });
}

/** Stripe's notice that a checkout finished: check the signature with the company's secret, then confirm with Stripe. */
export async function stripeNotice(db: Db, opts: PayOptions, signature: string, raw: string): Promise<{ handled: boolean; status?: string }> {
  let event: any;
  try { event = JSON.parse(raw); } catch { throw new ValidationError('not JSON'); }
  const obj = event?.data?.object;
  if (!['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.expired'].includes(event?.type) || obj?.object !== 'checkout.session') return { handled: false };
  const tenantId = await db.withTenant({ tenantId: '00000000-0000-0000-0000-000000000000', userId: null },
    async (tx) => (await one(tx, 'SELECT fin.payment_link_tenant($1, $2) AS t', ['stripe', String(obj.id)]))?.t as string | null);
  if (!tenantId) return { handled: false };
  return db.withTenant({ tenantId, userId: null }, async (tx) => {
    const l = await one(tx, `SELECT * FROM fin.payment_links WHERE provider = 'stripe' AND provider_ref = $1 FOR UPDATE`, [String(obj.id)]);
    const g = await one(tx, 'SELECT sealed_webhook FROM int.payment_gateway_secrets WHERE company_id = $1', [l.company_id]);
    if (!g?.sealed_webhook || !verifyStripeSignature(signature, raw, open(opts.secretKey, g.sealed_webhook))) throw new ValidationError('the Stripe signature does not match');
    const r = await confirmLink(tx, opts, l, l.created_by);
    return { handled: true, status: r.status };
  });
}

/** A gateway's notice about one page: find its tenant and link, check the notice with the company's secret, then confirm with the gateway. */
async function notice(db: Db, opts: PayOptions, provider: Provider, ref: string, verify: (g: Gw) => boolean): Promise<{ handled: boolean; status?: string }> {
  if (!ref) return { handled: false };
  const tenantId = await db.withTenant({ tenantId: '00000000-0000-0000-0000-000000000000', userId: null },
    async (tx) => (await one(tx, 'SELECT fin.payment_link_tenant($1, $2) AS t', [provider, ref]))?.t as string | null);
  if (!tenantId) return { handled: false };
  return db.withTenant({ tenantId, userId: null }, async (tx) => {
    const l = await one(tx, `SELECT * FROM fin.payment_links WHERE provider = $1 AND provider_ref = $2 FOR UPDATE`, [provider, ref]);
    const g = await gatewayKey(tx, opts, l.company_id);
    if (g.provider !== provider || !verify(g)) throw new ValidationError(`the ${PROVIDERS[provider]} signature does not match`);
    const r = await confirmLink(tx, opts, l, l.created_by);
    return { handled: true, status: r.status };
  });
}

const sameText = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** PayTabs' callback: the "signature" header is the HMAC-SHA256 (hex) of the body exactly as sent, with the profile's server key. */
export function verifyPaytabsSignature(signature: string, body: string, serverKey: string): boolean {
  return /^[0-9a-f]{64}$/i.test(signature) && sameText(signature.toLowerCase(), createHmac('sha256', serverKey).update(body).digest('hex'));
}
export async function paytabsNotice(db: Db, opts: PayOptions, signature: string, raw: string) {
  let event: any;
  try { event = JSON.parse(raw); } catch { throw new ValidationError('not JSON'); }
  return notice(db, opts, 'paytabs', String(event?.tran_ref ?? ''), (g) => verifyPaytabsSignature(signature, raw, g.key));
}

/** N-Genius sends a header of the merchant's choosing with each notice: BAATS expects X-BAATS-Secret with the value saved as the webhook secret. */
export async function ngeniusNotice(db: Db, opts: PayOptions, secret: string, raw: string) {
  let event: any;
  try { event = JSON.parse(raw); } catch { throw new ValidationError('not JSON'); }
  return notice(db, opts, 'ngenius', String(event?.order?.reference ?? ''), (g) => !!g.sealed_webhook && !!secret && sameText(secret, open(opts.secretKey, g.sealed_webhook) as string));
}
