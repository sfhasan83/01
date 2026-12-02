import { createCipheriv, createDecipheriv, createHash, createHmac, createSign, generateKeyPairSync, privateDecrypt, constants, timingSafeEqual } from 'node:crypto';

/**
 * Stand-ins for three tax authority APIs, for the trial console and the tests:
 *
 *   HMRC  Making Tax Digital for VAT: the OAuth sign-in, obligations, returns,
 *         liabilities and payments, and the fraud prevention headers checked.
 *   FBR   Pakistan digital invoicing: an invoice gets an FBR invoice number.
 *   IRP   India's Invoice Registration Portal: sign-in with the encrypted app
 *         key, then an IRN, an acknowledgement and a signed QR code.
 *
 * They answer in the authorities' own shapes and check what the real ones check
 * in outline, not every rule. Returns filed with the HMRC stand-in are kept in
 * memory, so they are forgotten when the server restarts.
 */

export const HMRC_STANDIN = 'https://hmrc-standin.baats.local';
export const FBR_STANDIN = 'https://fbr-standin.baats.local';
export const IRP_STANDIN = 'https://irp-standin.baats.local';

const SEED = createHash('sha256').update('baats-filing-standin-v1').digest();
const mac = (s: string) => createHmac('sha256', SEED).update(s).digest('base64url').slice(0, 32);
const signed = (kind: string, payload: object) => { const p = Buffer.from(JSON.stringify(payload)).toString('base64url'); return `${kind}.${p}.${mac(kind + p)}`; };
function unsign(kind: string, token: string | undefined | null): any {
  const m = /^([a-z]+)\.([\w-]+)\.([\w-]+)$/.exec(token ?? '');
  if (!m || m[1] !== kind) return null;
  const want = Buffer.from(mac(kind + m[2])), got = Buffer.from(m[3]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return JSON.parse(Buffer.from(m[2], 'base64url').toString('utf8'));
}

type Answer = { status: number; body: unknown; headers?: Record<string, string> };
const json = (status: number, body: unknown, headers?: Record<string, string>): Answer => ({ status, body, headers });

// ---------------------------------------------------------------------------
// HMRC
// ---------------------------------------------------------------------------

const filed = new Map<string, Map<string, { body: any; processingDate: string; formBundleNumber: string; chargeRefNumber?: string }>>();
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const addMonths = (s: string, n: number) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + n); return iso(d); };

/** Calendar quarters overlapping the range, keyed like HMRC's period keys (26A1 is January to March 2026). */
function quarters(from: string, to: string) {
  const out: { periodKey: string; start: string; end: string; due: string }[] = [];
  let y = Number(from.slice(0, 4)), q = Math.floor((Number(from.slice(5, 7)) - 1) / 3);
  for (;;) {
    const start = `${y}-${String(q * 3 + 1).padStart(2, '0')}-01`;
    if (start > to) break;
    const end = addDays(addMonths(start, 3), -1);
    out.push({ periodKey: `${String(y).slice(2)}A${q + 1}`, start, end, due: addDays(addMonths(end, 1), 7) });
    if (++q === 4) { q = 0; y++; }
  }
  return out;
}

const REQUIRED_FRAUD: Record<string, string[]> = {
  DESKTOP_APP_DIRECT: ['gov-client-device-id', 'gov-client-user-ids', 'gov-client-timezone', 'gov-client-local-ips', 'gov-client-local-ips-timestamp',
    'gov-client-user-agent', 'gov-vendor-version', 'gov-vendor-product-name', 'gov-vendor-license-ids'],
  WEB_APP_VIA_SERVER: ['gov-client-device-id', 'gov-client-user-ids', 'gov-client-timezone', 'gov-client-public-ip', 'gov-client-public-ip-timestamp',
    'gov-client-public-port', 'gov-client-browser-js-user-agent', 'gov-vendor-version', 'gov-vendor-product-name', 'gov-vendor-license-ids', 'gov-vendor-forwarded'],
};
function fraudProblems(h: Record<string, string>): string[] {
  const method = h['gov-client-connection-method'];
  const need = REQUIRED_FRAUD[method];
  if (!need) return [`Gov-Client-Connection-Method ${method ?? '(missing)'} is not one this stand-in knows`];
  const out = need.filter((k) => !h[k]).map((k) => `${k} is missing`);
  if (h['gov-client-timezone'] && !/^UTC[+-]\d{2}:\d{2}$/.test(h['gov-client-timezone'])) out.push('gov-client-timezone must look like UTC+04:00');
  if (h['gov-client-device-id'] && !/^[0-9a-f-]{36}$/i.test(h['gov-client-device-id'])) out.push('gov-client-device-id must be a UUID');
  return out;
}

function hmrc(method: string, url: URL, h: Record<string, string>, raw: string): Answer {
  const p = url.pathname;
  // The sign-in page: the user agrees and is sent back with a code.
  if (method === 'GET' && p === '/oauth/authorize') {
    const q = url.searchParams;
    if (q.get('response_type') !== 'code' || !q.get('client_id') || !q.get('redirect_uri')) return json(400, { code: 'INVALID_REQUEST', message: 'response_type, client_id and redirect_uri are needed' });
    if (!(q.get('scope') ?? '').split(' ').includes('write:vat')) return json(400, { code: 'INVALID_SCOPE', message: 'scope must include write:vat' });
    const code = signed('code', { c: q.get('client_id'), r: q.get('redirect_uri'), t: Date.now() });
    const back = new URL(q.get('redirect_uri')!); back.searchParams.set('code', code); if (q.get('state')) back.searchParams.set('state', q.get('state')!);
    return json(303, '', { location: back.toString() });
  }
  if (method === 'POST' && p === '/oauth/token') {
    const f = new URLSearchParams(raw);
    if (!f.get('client_id') || !f.get('client_secret')) return json(401, { error: 'invalid_client' });
    let ok = false;
    if (f.get('grant_type') === 'authorization_code') {
      const c = unsign('code', f.get('code'));
      ok = !!c && c.c === f.get('client_id') && c.r === f.get('redirect_uri') && Date.now() - c.t < 600_000;
    } else if (f.get('grant_type') === 'refresh_token') ok = !!unsign('refresh', f.get('refresh_token'));
    else if (f.get('grant_type') === 'client_credentials') {
      return json(200, { access_token: signed('app', { exp: Date.now() + 4 * 3600_000 }), expires_in: 14400, scope: '', token_type: 'bearer' });
    }
    if (!ok) return json(400, { error: 'invalid_grant', error_description: 'the code or refresh token is not valid' });
    const exp = Date.now() + 4 * 3600_000;
    return json(200, { access_token: signed('access', { exp }), refresh_token: signed('refresh', { n: Math.random() }), expires_in: 14400, scope: 'read:vat write:vat', token_type: 'bearer' });
  }
  // Application-restricted: test businesses and the fraud prevention header check.
  if (p === '/create-test-user/organisations' || p === '/test/fraud-prevention-headers/validate') {
    const app = unsign('app', /^Bearer (.+)$/.exec(h.authorization ?? '')?.[1]);
    if (!app || app.exp < Date.now()) return json(401, { code: 'INVALID_CREDENTIALS', message: 'Invalid Authentication information provided' });
    if (method === 'POST' && p === '/create-test-user/organisations') {
      let b: any; try { b = JSON.parse(raw); } catch { return json(400, { code: 'INVALID_REQUEST', message: 'Invalid request' }); }
      if (!(b.serviceNames ?? []).includes('mtd-vat')) return json(400, { code: 'INVALID_REQUEST', message: 'serviceNames must include mtd-vat' });
      const n = Date.now() % 1e8;
      const vrn = String(100000000 + (n % 899999999)).slice(0, 9);
      return json(201, { userId: String(n).padStart(12, '0'), password: 'standin', userFullName: 'Ida Standin', emailAddress: 'ida@example.com', vrn,
        organisationDetails: { name: 'Company STANDIN', address: { line1: '1 Test Street', postcode: 'TS1 1TS' } } });
    }
    if (method === 'GET') {
      const fp = fraudProblems(h);
      return json(200, fp.length ? { specVersion: '3.3', code: 'INVALID_HEADERS', message: 'At least 1 header is invalid', errors: fp.map((message) => ({ code: 'INVALID_HEADER', message, headers: [] })) }
        : { specVersion: '3.3', code: 'VALID_HEADERS', message: 'All headers appear to be valid' });
    }
  }
  const m = /^\/organisations\/vat\/([^/]+)\/(obligations|returns|liabilities|payments)(?:\/([^/]+))?$/.exec(p);
  if (!m) return json(404, { code: 'MATCHING_RESOURCE_NOT_FOUND', message: 'A resource with the name in the request can not be found in the API' });
  const tok = unsign('access', /^Bearer (.+)$/.exec(h.authorization ?? '')?.[1]);
  if (!tok || tok.exp < Date.now()) return json(401, { code: 'INVALID_CREDENTIALS', message: 'Invalid Authentication information provided' });
  if (h.accept !== 'application/vnd.hmrc.1.0+json') return json(406, { code: 'ACCEPT_HEADER_INVALID', message: 'The accept header is missing or invalid' });
  const fp = fraudProblems(h);
  if (fp.length) return json(400, { code: 'INVALID_HEADER', message: 'The fraud prevention headers are incomplete', errors: fp.map((message) => ({ code: 'INVALID_HEADER', message })) });
  const [, vrn, what, key] = m;
  if (!/^\d{9}$/.test(vrn)) return json(400, { code: 'VRN_INVALID', message: 'The provided VRN is invalid' });
  const mine = filed.get(vrn) ?? new Map();
  const q = url.searchParams;
  const range = () => {
    const from = q.get('from'), to = q.get('to');
    if (!from || !/^\d{4}-\d{2}-\d{2}$/.test(from)) return { err: json(400, { code: 'INVALID_DATE_FROM', message: 'Invalid date from' }) };
    if (!to || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) return { err: json(400, { code: 'INVALID_DATE_TO', message: 'Invalid date to' }) };
    if (addDays(from, 366) < to) return { err: json(400, { code: 'INVALID_DATE_RANGE', message: 'Invalid date range, must be 366 days or less' }) };
    return { from, to };
  };
  if (method === 'GET' && what === 'obligations') {
    const status = q.get('status');
    let from: string, to: string;
    if (status === 'O' && !q.get('from')) { to = iso(new Date()); from = addDays(to, -365); }
    else { const r = range(); if (r.err) return r.err; from = r.from!; to = r.to!; }
    const all = quarters(from, to).filter((o) => o.start <= iso(new Date())).map((o) => {
      const f = mine.get(o.periodKey);
      return f ? { ...o, status: 'F', received: f.processingDate.slice(0, 10) } : { ...o, status: 'O' };
    });
    const list = status ? all.filter((o) => o.status === status) : all;
    if (!list.length) return json(404, { code: 'NOT_FOUND', message: 'The requested resource could not be found' });
    return json(200, { obligations: list });
  }
  if (method === 'POST' && what === 'returns' && !key) {
    let b: any; try { b = JSON.parse(raw); } catch { return json(400, { code: 'INVALID_REQUEST', message: 'Invalid request' }); }
    const errors: { code: string; message: string; path: string }[] = [];
    const money = (k: string, whole = false) => {
      const v = b[k];
      if (typeof v !== 'number' || (whole ? !Number.isInteger(v) : Math.round(v * 100) !== v * 100)) errors.push({ code: 'INVALID_MONETARY_AMOUNT', message: `${k} is not a valid amount`, path: `/${k}` });
    };
    ['vatDueSales', 'vatDueAcquisitions', 'totalVatDue', 'vatReclaimedCurrPeriod', 'netVatDue'].forEach((k) => money(k));
    ['totalValueSalesExVAT', 'totalValuePurchasesExVAT', 'totalValueGoodsSuppliedExVAT', 'totalAcquisitionsExVAT'].forEach((k) => money(k, true));
    if (!errors.length) {
      if (Math.round((b.vatDueSales + b.vatDueAcquisitions) * 100) !== Math.round(b.totalVatDue * 100)) errors.push({ code: 'VAT_TOTAL_VALUE', message: 'totalVatDue should equal vatDueSales + vatDueAcquisitions', path: '/totalVatDue' });
      if (Math.round(Math.abs(b.totalVatDue - b.vatReclaimedCurrPeriod) * 100) !== Math.round(b.netVatDue * 100)) errors.push({ code: 'VAT_NET_VALUE', message: 'netVatDue should be the difference between the largest and the smallest values among totalVatDue and vatReclaimedCurrPeriod', path: '/netVatDue' });
    }
    if (b.finalised !== true) errors.push({ code: 'NOT_FINALISED', message: 'User has not declared VAT return as final', path: '/finalised' });
    if (errors.length) return json(400, { code: 'INVALID_REQUEST', message: 'Invalid request', errors });
    const ob = quarters(addDays(iso(new Date()), -800), iso(new Date())).find((o) => o.periodKey === b.periodKey);
    if (!ob) return json(403, { code: 'PERIOD_KEY_INVALID', message: 'Period key is invalid' });
    if (mine.has(b.periodKey)) return json(403, { code: 'DUPLICATE_SUBMISSION', message: 'The VAT return was already submitted for the given period.' });
    const processingDate = new Date().toISOString();
    const formBundleNumber = String(BigInt('0x' + createHash('sha256').update(vrn + b.periodKey).digest('hex').slice(0, 12))).padStart(12, '0').slice(-12);
    const due = b.netVatDue > 0 && b.totalVatDue > b.vatReclaimedCurrPeriod;
    const rec = { body: b, processingDate, formBundleNumber, ...(due ? { chargeRefNumber: `XM00${formBundleNumber.slice(-10)}` } : {}) };
    mine.set(b.periodKey, rec); filed.set(vrn, mine);
    return json(201, { processingDate, paymentIndicator: 'BANK', formBundleNumber, ...(due ? { chargeRefNumber: rec.chargeRefNumber } : {}) });
  }
  if (method === 'GET' && what === 'returns' && key) {
    const f = mine.get(decodeURIComponent(key));
    if (!f) return json(404, { code: 'NOT_FOUND', message: 'The requested resource could not be found' });
    return json(200, f.body);
  }
  if (method === 'GET' && (what === 'liabilities' || what === 'payments')) {
    const r = range(); if (r.err) return r.err;
    const owed = [...mine.values()].map((f) => ({ f, ob: quarters(addDays(iso(new Date()), -800), iso(new Date())).find((o) => o.periodKey === f.body.periodKey)! }))
      .filter(({ f, ob }) => f.chargeRefNumber && ob.start <= r.to! && ob.end >= r.from!);
    if (!owed.length) return json(404, { code: 'NOT_FOUND', message: 'The requested resource could not be found' });
    if (what === 'payments') return json(404, { code: 'NOT_FOUND', message: 'The requested resource could not be found' });
    return json(200, { liabilities: owed.map(({ f, ob }) => ({ taxPeriod: { from: ob.start, to: ob.end }, type: 'VAT Return Debit Charge',
      originalAmount: f.body.netVatDue, outstandingAmount: f.body.netVatDue, due: ob.due })) });
  }
  return json(405, { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' });
}

// ---------------------------------------------------------------------------
// FBR
// ---------------------------------------------------------------------------

function fbr(method: string, url: URL, h: Record<string, string>, raw: string): Answer {
  if (method === 'GET' && url.pathname === '/pdi/v1/provinces') {
    if (!/^Bearer \S{6,}$/.test(h.authorization ?? '')) return json(401, { error: 'Unauthorized' });
    return json(200, ['BALOCHISTAN', 'AZAD JAMMU AND KASHMIR', 'CAPITAL TERRITORY', 'KHYBER PAKHTUNKHWA', 'PUNJAB', 'SINDH', 'GILGIT BALTISTAN'].map((d, i) => ({ stateProvinceCode: i + 2, stateProvinceDesc: d })));
  }
  const m = /^\/di_data\/v1\/di\/(postinvoicedata|validateinvoicedata)(_sb)?$/.exec(url.pathname);
  if (method !== 'POST' || !m) return json(404, { error: 'not found' });
  if (!/^Bearer \S{6,}$/.test(h.authorization ?? '')) return json(401, { error: 'Unauthorized: the security token is missing or not valid' });
  let b: any; try { b = JSON.parse(raw); } catch { return json(400, { error: 'invalid JSON' }); }
  const errs: { itemSNo: string; errorCode: string; error: string }[] = [];
  const top = (code: string, error: string) => errs.push({ itemSNo: '', errorCode: code, error });
  if (!/^(\d{7}|\d{13})$/.test(b.sellerNTNCNIC ?? '')) top('0002', 'Seller NTN/CNIC must be 7 or 13 digits');
  if (!b.invoiceDate || !/^\d{4}-\d{2}-\d{2}$/.test(b.invoiceDate)) top('0043', 'Invoice date is not valid');
  if (b.buyerRegistrationType === 'Registered' && !/^(\d{7}|\d{13})$/.test(b.buyerNTNCNIC ?? '')) top('0009', 'Buyer registration number is required for a registered buyer');
  if (m[2] && !/^SN\d{3}$/.test(b.scenarioId ?? '')) top('0300', 'scenarioId is required in the sandbox');
  if (!Array.isArray(b.items) || !b.items.length) top('0052', 'At least one item is required');
  const statuses = (b.items ?? []).map((it: any, i: number) => {
    const e: string[] = [];
    if (!/^\d{4}\.\d{4}$/.test(it.hsCode ?? '')) e.push('HS code is not valid');
    const rate = /^(\d+(?:\.\d+)?)%$/.exec(it.rate ?? '');
    if (rate && Math.abs(Number(it.valueSalesExcludingST) * Number(rate[1]) / 100 - Number(it.salesTaxApplicable)) > 1) e.push('Sales tax does not match the value and rate');
    e.forEach((error) => errs.push({ itemSNo: String(i + 1), errorCode: '0102', error }));
    return { itemSNo: String(i + 1), statusCode: e.length ? '01' : '00', status: e.length ? 'Invalid' : 'Valid', invoiceNo: '', errorCode: e.length ? '0102' : '', error: e.join('; ') };
  });
  const valid = !errs.length;
  const invoiceNumber = valid && m[1] === 'postinvoicedata' ? `${b.sellerNTNCNIC}DI${Date.now()}` : '';
  return json(200, {
    invoiceNumber, dated: new Date().toISOString().replace('T', ' ').slice(0, 19),
    validationResponse: { statusCode: valid ? '00' : '01', status: valid ? 'Valid' : 'Invalid', error: errs.filter((x) => !x.itemSNo).map((x) => x.error).join('; '),
      invoiceStatuses: statuses.map((s: any, i: number) => ({ ...s, invoiceNo: invoiceNumber ? `${invoiceNumber}-${i + 1}` : '' })) },
  });
}

// ---------------------------------------------------------------------------
// IRP
// ---------------------------------------------------------------------------

let irpKeys: { publicKey: string; privateKey: string } | null = null;
function keys() {
  return (irpKeys ??= generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }));
}
/** The stand-in IRP's public key, which a client encrypts its sign-in with and checks signed QR codes against. */
export const irpStandinPublicKey = () => keys().publicKey;

export const aesEcb = (key: Buffer, data: Buffer, decrypt = false) => {
  const c = decrypt ? createDecipheriv('aes-256-ecb', key, null) : createCipheriv('aes-256-ecb', key, null);
  return Buffer.concat([c.update(data), c.final()]);
};
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
function jwt(payload: object): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'standin' })), body = b64url(JSON.stringify(payload));
  return `${head}.${body}.${createSign('RSA-SHA256').update(`${head}.${body}`).sign(keys().privateKey, 'base64url')}`;
}
/**
 * RSA PKCS#1 v1.5 decryption for the stand-in. Node 22 refuses RSA_PKCS1_PADDING for
 * privateDecrypt on some builds (CVE-2023-46809 hardening), so decrypt raw and strip
 * the 00 02 <nonzero padding> 00 prefix here. This only ever runs on the local stand-in.
 */
function pkcs1Decrypt(data: Buffer): Buffer {
  const em = privateDecrypt({ key: keys().privateKey, padding: constants.RSA_NO_PADDING }, data);
  const sep = em.indexOf(0, 2);
  if (em[0] !== 0 || em[1] !== 2 || sep < 10) throw new Error('bad padding');
  return em.subarray(sep + 1);
}
const irpError = (code: string, message: string) => json(200, { Status: 0, ErrorDetails: [{ ErrorCode: code, ErrorMessage: message }], Data: null, InfoDtls: null });
const issued = new Map<string, any>();

function irp(method: string, url: URL, h: Record<string, string>, raw: string): Answer {
  if (method !== 'POST' && !(method === 'GET' && url.pathname.startsWith('/eivital/v1.04/Master/gstin/'))) return json(404, { error: 'not found' });
  if (!h.client_id || !h.client_secret || !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(h.gstin ?? '')) return irpError('1005', 'Invalid client id, secret or GSTIN');
  const gm = /^\/eivital\/v1\.04\/Master\/gstin\/([0-9A-Z]{15})$/.exec(url.pathname);
  if (gm) {
    const tok = unsign('irp', h.authtoken);
    if (!tok || tok.exp < Date.now() || tok.g !== h.gstin || tok.u !== h.user_name) return irpError('1005', 'Invalid Token');
    const sek = createHash('sha256').update(SEED).update(tok.u + tok.g).digest();
    const d = { Gstin: gm[1], TradeName: 'Stand-in Trader', LegalName: 'Stand-in Trader Pvt Ltd', AddrBnm: '', AddrBno: '5', AddrFlno: '', AddrSt: 'Nariman Point', AddrLoc: 'Mumbai',
      StateCode: Number(gm[1].slice(0, 2)), AddrPncd: 400021, TxpType: 'REG', Status: 'ACT', BlkStatus: 'U', DtReg: '2017-07-01', DtDReg: null };
    return json(200, { Status: 1, ErrorDetails: null, Data: aesEcb(sek, Buffer.from(JSON.stringify(d))).toString('base64'), InfoDtls: null });
  }
  let b: any; try { b = JSON.parse(raw); } catch { return irpError('2150', 'Invalid JSON'); }
  if (url.pathname === '/eivital/v1.04/auth') {
    let creds: any;
    try { creds = JSON.parse(Buffer.from(pkcs1Decrypt(Buffer.from(b.Data, 'base64')).toString('utf8'), 'base64').toString('utf8')); }
    catch { return irpError('1001', 'The request could not be decrypted with the IRP public key'); }
    const appKey = Buffer.from(String(creds.AppKey ?? ''), 'base64');
    if (appKey.length !== 32 || !creds.UserName || !creds.Password) return irpError('1002', 'Invalid user name, password or app key');
    const sek = createHash('sha256').update(SEED).update(creds.UserName + h.gstin).digest();
    const exp = new Date(Date.now() + 6 * 3600_000);
    return json(200, { Status: 1, ErrorDetails: null, Data: { ClientId: h.client_id, UserName: creds.UserName, AuthToken: signed('irp', { g: h.gstin, u: creds.UserName, exp: exp.getTime() }),
      Sek: aesEcb(appKey, sek).toString('base64'), TokenExpiry: new Date(exp.getTime() + 5.5 * 3600_000).toISOString().replace('T', ' ').slice(0, 19) } });
  }
  if (url.pathname === '/eicore/v1.03/Invoice') {
    const tok = unsign('irp', h.authtoken);
    if (!tok || tok.exp < Date.now() || tok.g !== h.gstin || tok.u !== h.user_name) return irpError('1005', 'Invalid Token');
    const sek = createHash('sha256').update(SEED).update(tok.u + tok.g).digest();
    let inv: any;
    try { inv = JSON.parse(aesEcb(sek, Buffer.from(b.Data, 'base64'), true).toString('utf8')); } catch { return irpError('2150', 'The invoice could not be decrypted with the session key'); }
    if (inv.SellerDtls?.Gstin !== h.gstin) return irpError('2211', 'The seller GSTIN does not match the GSTIN signed in');
    if (inv.Version !== '1.1' || !inv.DocDtls?.No || !/^\d{2}\/\d{2}\/\d{4}$/.test(inv.DocDtls?.Dt ?? '')) return irpError('2172', 'Document details are not valid');
    const items = inv.ItemList ?? [];
    const sum = items.reduce((s: number, it: any) => s + Number(it.TotItemVal), 0);
    if (Math.abs(sum - Number(inv.ValDtls?.TotInvVal)) > 1) return irpError('2194', 'The total invoice value does not match the items');
    const [dd, mm, yyyy] = inv.DocDtls.Dt.split('/').map(Number);
    const fy = mm >= 4 ? `${yyyy}-${String(yyyy + 1).slice(2)}` : `${yyyy - 1}-${String(yyyy).slice(2)}`;
    const irn = createHash('sha256').update(`${inv.SellerDtls.Gstin}${fy}${inv.DocDtls.Typ}${String(inv.DocDtls.No).toUpperCase()}`).digest('hex');
    void dd;
    if (issued.has(irn)) return irpError('2150', 'Duplicate IRN');
    const now = new Date(Date.now() + 5.5 * 3600_000).toISOString().replace('T', ' ').slice(0, 19);
    const ackNo = Number(String(Date.now()).slice(-12)) + issued.size;
    const qr = { SellerGstin: inv.SellerDtls.Gstin, BuyerGstin: inv.BuyerDtls?.Gstin, DocNo: inv.DocDtls.No, DocTyp: inv.DocDtls.Typ, DocDt: inv.DocDtls.Dt,
      TotInvVal: inv.ValDtls.TotInvVal, ItemCnt: items.length, MainHsnCode: items[0]?.HsnCd, Irn: irn, IrnDt: now };
    const out = { AckNo: ackNo, AckDt: now, Irn: irn, SignedInvoice: jwt({ data: JSON.stringify({ ...inv, Irn: irn, AckNo: ackNo, AckDt: now }), iss: 'NIC' }),
      SignedQRCode: jwt({ data: JSON.stringify(qr), iss: 'NIC' }), Status: 'ACT', EwbNo: null, EwbDt: null, EwbValidTill: null, Remarks: null };
    issued.set(irn, out);
    return json(200, { Status: 1, ErrorDetails: null, Data: aesEcb(sek, Buffer.from(JSON.stringify(out))).toString('base64'), InfoDtls: null });
  }
  return json(404, { error: 'not found' });
}

/** A fetch that answers calls to the stand-in hosts itself and passes every other call on. */
export function filingStandinFetch(next: typeof fetch): typeof fetch {
  return (async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const route = url.origin === HMRC_STANDIN ? hmrc : url.origin === FBR_STANDIN ? fbr : url.origin === IRP_STANDIN ? irp : null;
    if (!route) return next(input, init);
    const h: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { h[k] = v; });
    const a = route((init?.method ?? 'GET').toUpperCase(), url, h, typeof init?.body === 'string' ? init.body : '');
    const isJson = typeof a.body !== 'string';
    return new Response(isJson ? JSON.stringify(a.body) : (a.body as string), { status: a.status, headers: { ...(isJson ? { 'content-type': 'application/json' } : {}), ...a.headers } });
  }) as typeof fetch;
}
