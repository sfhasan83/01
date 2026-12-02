import { createHash, createPublicKey, publicEncrypt, randomBytes, constants } from 'node:crypto';
import { networkInterfaces, userInfo, type as osType, release as osRelease } from 'node:os';
import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Tx } from '../core/db.ts';
import { authorize } from '../iam/authz.ts';
import { open, seal } from '../ai/secrets.ts';
import { companyPack } from './country.ts';
import { fileVatReturn, computeVatReturn } from './tax.ts';
import { mtdBody } from './vat_europe.ts';
import { pkTaxId } from './einvoice_sa.ts';
import { aesEcb, FBR_STANDIN, filingStandinFetch, HMRC_STANDIN, IRP_STANDIN, irpStandinPublicKey } from './filing_standin.ts';

/**
 * Filing with tax authorities through their APIs.
 *
 *   HMRC (UK)        Making Tax Digital for VAT. The user signs in to HMRC once
 *                    (OAuth); BAATS then reads the VAT obligations, files the
 *                    nine-box return for an open one, posts it to the ledger and
 *                    keeps HMRC's receipt, and shows liabilities and payments.
 *                    Every call carries the fraud prevention headers.
 *   FBR (Pakistan)   Digital invoicing: an issued e-invoice is posted to the FBR
 *                    with the company's security token and gets the FBR invoice
 *                    number, printed with its QR code.
 *   IRP (India)      E-invoice registration: sign in with the app key encrypted
 *                    with the IRP's public key, send the invoice encrypted with
 *                    the session key, keep the IRN, acknowledgement and signed QR.
 *
 * Every call to an authority is kept in fin.tax_submissions as sent and as
 * answered. The stand-ins in filing_standin.ts answer for all three in the trial
 * console and the tests.
 */

export type Authority = 'hmrc' | 'fbr' | 'irp';
export type FilingEnv = 'sandbox' | 'production' | 'standin';

export interface FilingOptions {
  secretKey: Buffer | null;
  fetchImpl?: typeof fetch;
  /** The trial console and tests: allow connections to the built-in stand-ins. */
  allowStandin?: boolean;
  /** Sent to HMRC as Gov-Vendor-Version. */
  vendorVersion?: string;
  /** The server's public IP, for Gov-Vendor-Public-IP when BAATS runs as a web app. */
  vendorPublicIp?: string;
  /** The software's HMRC application, used when a connection does not bring its own. */
  hmrc?: { clientId?: string; clientSecret?: string };
}

/** What the browser and the request tell us about the user's device, for HMRC's fraud prevention headers. */
export interface ClientInfo {
  ip?: string; port?: number; deviceId?: string; timezone?: string; screens?: string; windowSize?: string;
  userAgent?: string; doNotTrack?: boolean;
}

const COUNTRY: Record<Authority, string> = { hmrc: 'GB', fbr: 'PK', irp: 'IN' };
const NAME: Record<Authority, string> = { hmrc: 'HMRC', fbr: 'the FBR', irp: 'the IRP' };
const API: Record<Authority, Record<FilingEnv, string>> = {
  hmrc: { sandbox: 'https://test-api.service.hmrc.gov.uk', production: 'https://api.service.hmrc.gov.uk', standin: HMRC_STANDIN },
  fbr: { sandbox: 'https://gw.fbr.gov.pk', production: 'https://gw.fbr.gov.pk', standin: FBR_STANDIN },
  irp: { sandbox: 'https://einv-apisandbox.nic.in', production: '', standin: IRP_STANDIN },
};
const HMRC_SIGN_IN: Record<FilingEnv, string> = { sandbox: 'https://test-www.tax.service.gov.uk', production: 'https://www.tax.service.gov.uk', standin: HMRC_STANDIN };
const STANDIN_CLIENT = { clientId: 'baats-standin-app', clientSecret: 'standin-secret' };

function fetcher(opts: FilingOptions, env: FilingEnv): typeof fetch {
  if (env === 'standin') {
    if (!opts.allowStandin) throw new ValidationError('the tax authority stand-ins are only for the trial console and tests');
    return filingStandinFetch(opts.fetchImpl ?? fetch);
  }
  return opts.fetchImpl ?? fetch;
}

interface Answer { ok: boolean; status: number; body: any; headers: Headers }
async function call(opts: FilingOptions, env: FilingEnv, a: Authority, url: string, init: RequestInit): Promise<Answer> {
  let r: Response;
  try {
    r = await fetcher(opts, env)(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000), ...init });
  } catch (e) {
    throw new ValidationError(`${NAME[a]} could not be reached (${(e as Error).message}); try again later`);
  }
  const text = await r.text();
  let body: any; try { body = text ? JSON.parse(text) : {}; } catch { body = { message: text.slice(0, 300) }; }
  return { ok: r.ok, status: r.status, body, headers: r.headers };
}

/** The authority's reasons, joined. */
export function reasons(b: any): string {
  const list: string[] = [];
  if (Array.isArray(b?.errors)) list.push(...b.errors.map((e: any) => `${e.code ? `${e.code}: ` : ''}${e.message}`));
  if (Array.isArray(b?.ErrorDetails)) list.push(...b.ErrorDetails.map((e: any) => `${e.ErrorCode}: ${e.ErrorMessage}`));
  const v = b?.validationResponse;
  if (v) { if (v.error) list.push(v.error); for (const s of v.invoiceStatuses ?? []) if (s.error) list.push(`item ${s.itemSNo}: ${s.error}`); }
  if (!list.length) list.push(String(b?.message ?? b?.error_description ?? b?.error ?? 'no reason given'));
  else if (b?.message && !Array.isArray(b?.ErrorDetails)) list.unshift(b.message);
  return list.join('; ').slice(0, 1000);
}

const VIEW = `id, company_id, authority, environment, identifier, settings - 'publicKey' AS settings, status, access_expires, created_at, connected_at`;

async function connection(tx: Tx, id: string) {
  const c = await one(tx, 'SELECT * FROM fin.tax_connections WHERE id = $1', [id]);
  if (!c) throw new NotFoundError('tax authority connection');
  return c;
}
async function liveConnection(tx: Tx, companyId: string, authority: Authority) {
  const c = await one(tx, `SELECT * FROM fin.tax_connections WHERE company_id = $1 AND authority = $2 AND status <> 'retired'`, [companyId, authority]);
  if (!c) throw new ValidationError(`connect the company to ${NAME[authority]} first (Finance: tax filing)`);
  if (c.status !== 'connected') throw new ValidationError(`finish connecting the company to ${NAME[authority]} first`);
  return c;
}

export async function listConnections(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'fin.report.read', { unitId: companyId });
  return many(tx, `SELECT ${VIEW} FROM fin.tax_connections WHERE company_id = $1 ORDER BY created_at DESC`, [companyId]);
}

export async function listSubmissions(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'fin.report.read', { unitId: companyId });
  return many(tx, `SELECT id, authority, kind, reference, vat_return_id, einvoice_id, status, receipt, http_status, request, response, submitted_at
                     FROM fin.tax_submissions WHERE company_id = $1 ORDER BY submitted_at DESC LIMIT 200`, [companyId]);
}

async function record(tx: Tx, ctx: Ctx, c: any, kind: 'vat_return' | 'einvoice', reference: string, request: unknown, a: Answer, accepted: boolean, receipt: string | null,
  links: { vatReturnId?: string; einvoiceId?: string } = {}) {
  return one(tx, `INSERT INTO fin.tax_submissions (tenant_id, company_id, connection_id, authority, kind, reference, vat_return_id, einvoice_id, request, response, http_status, status, receipt, submitted_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id, authority, kind, reference, status, receipt, submitted_at`,
    [c.company_id, c.id, c.authority, kind, reference, links.vatReturnId ?? null, links.einvoiceId ?? null, JSON.stringify(request), JSON.stringify(a.body), a.status,
      accepted ? 'accepted' : 'rejected', receipt, ctx.userId]);
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export interface ConnectionInput {
  authority: Authority; environment: FilingEnv; identifier: string;
  clientId?: string; clientSecret?: string; username?: string; password?: string; token?: string; publicKey?: string; baseUrl?: string;
}

const IDENTIFIER: Record<Authority, [RegExp, string]> = {
  hmrc: [/^\d{9}$/, 'the VAT registration number has 9 digits (no GB prefix)'],
  fbr: [/^(\d{7}|\d{13})$/, 'the NTN has 7 digits, or use the 13-digit CNIC'],
  irp: [/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'the GSTIN has 15 characters, like 29AABCU9603R1ZM'],
};

/**
 * Connect a company to an authority. HMRC needs the user to sign in next
 * (authorizeHmrc, then finishHmrc); the FBR token is kept as given; IRP
 * credentials are tried at once, so a wrong password shows now.
 */
export async function createConnection(tx: Tx, ctx: Ctx, opts: FilingOptions, companyId: string, input: ConnectionInput) {
  await authorize(tx, ctx, 'fin.tax.manage', { unitId: companyId });
  const a = input.authority, env = input.environment;
  const pack = await companyPack(tx, companyId);
  if (pack.country !== COUNTRY[a]) throw new ValidationError(`${NAME[a]} is for companies in ${({ GB: 'the UK', PK: 'Pakistan', IN: 'India' } as Record<string, string>)[COUNTRY[a]]}`);
  if (env === 'standin' && !opts.allowStandin) throw new ValidationError('the tax authority stand-ins are only for the trial console and tests');
  if (!opts.secretKey) throw new ValidationError('this server has no secret key (BAATS_SECRET_KEY), so it cannot keep the credentials');
  const raw = input.identifier.replace(/[\s-]/g, '').replace(/^GB/i, '').toUpperCase();
  const identifier = a === 'fbr' ? pkTaxId(raw) : raw;
  if (!IDENTIFIER[a][0].test(identifier)) throw new ValidationError(IDENTIFIER[a][1]);
  if (await one(tx, `SELECT 1 FROM fin.tax_connections WHERE company_id = $1 AND authority = $2 AND status <> 'retired'`, [companyId, a]))
    throw new ConflictError(`the company is already connected to ${NAME[a]}; disconnect it first`);
  const settings: Record<string, string> = {};
  let secret: Record<string, string>;
  if (a === 'hmrc') {
    const cid = input.clientId ?? (env === 'standin' ? STANDIN_CLIENT.clientId : opts.hmrc?.clientId);
    const cs = input.clientSecret ?? (env === 'standin' ? STANDIN_CLIENT.clientSecret : opts.hmrc?.clientSecret);
    if (!cid || !cs) throw new ValidationError('give the client ID and secret of the HMRC application (from the HMRC Developer Hub)');
    settings.clientId = cid; secret = { clientSecret: cs };
  } else if (a === 'fbr') {
    if (!input.token || input.token.length < 6) throw new ValidationError('give the security token from the FBR IRIS portal (Digital invoicing, API integration)');
    secret = { token: input.token };
  } else {
    if (!input.clientId || !input.clientSecret || !input.username || !input.password) throw new ValidationError('give the IRP API user name and password, and the client ID and secret');
    if (env !== 'standin') {
      if (!input.publicKey) throw new ValidationError('give the IRP public key (the .pem file from the e-invoice portal, for this environment)');
      try { createPublicKey(input.publicKey); } catch { throw new ValidationError('the IRP public key is not a PEM public key'); }
      settings.publicKey = input.publicKey;
    }
    if (env === 'production') {
      if (!input.baseUrl || !/^https:\/\/[^/]+/.test(input.baseUrl)) throw new ValidationError('give the IRP production API address your GSP or NIC gave you');
      settings.baseUrl = input.baseUrl.replace(/\/+$/, '');
    }
    settings.clientId = input.clientId; settings.username = input.username;
    secret = { clientSecret: input.clientSecret, password: input.password };
  }
  const c = await one(tx, `INSERT INTO fin.tax_connections (tenant_id, company_id, authority, environment, identifier, settings, secret_sealed, status, connected_at, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [companyId, a, env, identifier, JSON.stringify(settings), seal(opts.secretKey, JSON.stringify(secret)), a === 'fbr' ? 'connected' : 'new', a === 'fbr' ? new Date() : null, ctx.userId]);
  if (a === 'irp') await irpSession(tx, opts, c);
  return one(tx, `SELECT ${VIEW} FROM fin.tax_connections WHERE id = $1`, [c.id]);
}

export async function retireConnection(tx: Tx, ctx: Ctx, id: string) {
  const c = await connection(tx, id);
  await authorize(tx, ctx, 'fin.tax.manage', { unitId: c.company_id });
  if (c.status === 'retired') throw new ConflictError('the connection is already closed');
  return one(tx, `UPDATE fin.tax_connections SET status = 'retired', access_sealed = NULL, oauth_state = NULL WHERE id = $1 RETURNING ${VIEW}`, [id]);
}

// ---------------------------------------------------------------------------
// HMRC: sign-in
// ---------------------------------------------------------------------------

/** The HMRC sign-in page to send the user to. In the stand-in, the page agrees at once and the code is returned too. */
export async function authorizeHmrc(tx: Tx, ctx: Ctx, opts: FilingOptions, id: string, redirectUri: string) {
  const c = await connection(tx, id);
  await authorize(tx, ctx, 'fin.tax.manage', { unitId: c.company_id });
  if (c.authority !== 'hmrc') throw new ValidationError('only HMRC connections sign in this way');
  if (c.status === 'retired') throw new ConflictError('the connection is closed');
  if (!/^https?:\/\/[^\s]+$/.test(redirectUri)) throw new ValidationError('the return address must be a web address');
  const state = `${c.id}.${randomBytes(16).toString('base64url')}`;
  await tx.query('UPDATE fin.tax_connections SET oauth_state = $2 WHERE id = $1', [id, state]);
  const u = new URL('/oauth/authorize', HMRC_SIGN_IN[c.environment as FilingEnv]);
  u.search = new URLSearchParams({ response_type: 'code', client_id: c.settings.clientId, scope: 'read:vat write:vat', redirect_uri: redirectUri, state }).toString();
  let code: string | null = null;
  if (c.environment === 'standin') {
    const r = await call(opts, 'standin', 'hmrc', u.toString(), { method: 'GET' });
    code = new URL(r.headers.get('location') ?? redirectUri).searchParams.get('code');
  }
  return { url: u.toString(), state, code };
}

async function tokenCall(opts: FilingOptions, c: any, form: Record<string, string>) {
  const secret = JSON.parse(open(opts.secretKey, c.secret_sealed));
  const a = await call(opts, c.environment, 'hmrc', `${API.hmrc[c.environment as FilingEnv]}/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ ...form, client_id: c.settings.clientId, client_secret: secret.clientSecret }).toString(),
  });
  if (!a.ok || !a.body?.access_token) throw new ValidationError(`HMRC did not grant access: ${reasons(a.body)}; sign in to HMRC again`);
  return a.body;
}
const sealTokens = (opts: FilingOptions, t: any) => seal(opts.secretKey, JSON.stringify({ access: t.access_token, refresh: t.refresh_token }));

/** Back from HMRC's sign-in page: exchange the code for tokens. */
export async function finishHmrc(tx: Tx, ctx: Ctx, opts: FilingOptions, id: string, input: { code: string; state: string; redirectUri: string }) {
  const c = await connection(tx, id);
  await authorize(tx, ctx, 'fin.tax.manage', { unitId: c.company_id });
  if (!c.oauth_state || c.oauth_state !== input.state) throw new ValidationError('this sign-in was not started here, or has expired; start it again');
  const t = await tokenCall(opts, c, { grant_type: 'authorization_code', code: input.code, redirect_uri: input.redirectUri });
  return one(tx, `UPDATE fin.tax_connections SET status = 'connected', access_sealed = $2, access_expires = now() + make_interval(secs => $3), oauth_state = NULL,
    connected_at = now() WHERE id = $1 RETURNING ${VIEW}`, [id, sealTokens(opts, t), Number(t.expires_in ?? 14400) - 60]);
}

async function hmrcToken(tx: Tx, opts: FilingOptions, c: any): Promise<string> {
  const tokens = JSON.parse(open(opts.secretKey, c.access_sealed));
  if (c.access_expires && new Date(c.access_expires) > new Date()) return tokens.access;
  if (!tokens.refresh) throw new ValidationError('the HMRC sign-in has expired; sign in to HMRC again');
  const t = await tokenCall(opts, c, { grant_type: 'refresh_token', refresh_token: tokens.refresh });
  await tx.query('UPDATE fin.tax_connections SET access_sealed = $2, access_expires = now() + make_interval(secs => $3) WHERE id = $1',
    [c.id, sealTokens(opts, { refresh_token: tokens.refresh, ...t }), Number(t.expires_in ?? 14400) - 60]);
  return t.access_token;
}

// ---------------------------------------------------------------------------
// HMRC: fraud prevention headers
// ---------------------------------------------------------------------------

const pct = (s: string) => encodeURIComponent(s);
const isLoopback = (ip?: string) => !ip || ip === '::1' || ip.startsWith('127.') || ip === '::ffff:127.0.0.1';
function offset(tz?: string): string {
  if (tz && /^UTC[+-]\d{2}:\d{2}$/.test(tz)) return tz;
  const m = -new Date().getTimezoneOffset(), s = m < 0 ? '-' : '+', a = Math.abs(m);
  return `UTC${s}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

/**
 * HMRC's fraud prevention headers. When the browser runs on the same computer as
 * BAATS (the Windows installer), BAATS is a desktop app that talks to HMRC
 * directly and reads the computer's addresses itself; otherwise it is a web app
 * behind a server and the browser's details come from the request.
 */
export function fraudHeaders(ctx: Ctx, opts: FilingOptions, client: ClientInfo, now = new Date()): Record<string, string> {
  const device = client.deviceId && /^[0-9a-f-]{36}$/i.test(client.deviceId) ? client.deviceId
    : createHash('sha256').update(`${ctx.tenantId}:${ctx.userId}`).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
  const vendor = {
    'Gov-Vendor-Version': `baats-erp=${pct(opts.vendorVersion ?? 'dev')}`,
    'Gov-Vendor-Product-Name': pct('BAATS ERP'),
    'Gov-Vendor-License-IDs': `baats-erp=${createHash('sha256').update(ctx.tenantId).digest('hex')}`,
  };
  const common = {
    'Gov-Client-Device-ID': device,
    'Gov-Client-Timezone': offset(client.timezone),
    'Gov-Client-Multi-Factor': '',
    ...(client.screens ? { 'Gov-Client-Screens': client.screens } : {}),
    ...(client.windowSize ? { 'Gov-Client-Window-Size': client.windowSize } : {}),
  };
  if (isLoopback(client.ip)) {
    const nets = Object.values(networkInterfaces()).flat().filter((n) => n && !n.internal) as { address: string; mac: string }[];
    let osUser = 'user'; try { osUser = userInfo().username; } catch { /* no account name */ }
    return {
      'Gov-Client-Connection-Method': 'DESKTOP_APP_DIRECT',
      ...common,
      'Gov-Client-User-IDs': `os=${pct(osUser)}&baats-erp=${pct(ctx.userId ?? 'system')}`,
      'Gov-Client-Local-IPs': nets.map((n) => pct(n.address)).join(',') || pct('127.0.0.1'),
      'Gov-Client-Local-IPs-Timestamp': now.toISOString(),
      'Gov-Client-MAC-Addresses': [...new Set(nets.map((n) => n.mac).filter((m) => m && m !== '00:00:00:00:00:00'))].map(pct).join(','),
      'Gov-Client-User-Agent': `os-family=${pct(osType() === 'Windows_NT' ? 'Windows' : osType())}&os-version=${pct(osRelease())}&device-manufacturer=&device-model=`,
      ...vendor,
    };
  }
  return {
    'Gov-Client-Connection-Method': 'WEB_APP_VIA_SERVER',
    ...common,
    'Gov-Client-User-IDs': `baats-erp=${pct(ctx.userId ?? 'system')}`,
    'Gov-Client-Public-IP': client.ip!.replace(/^::ffff:/, ''),
    'Gov-Client-Public-IP-Timestamp': now.toISOString(),
    'Gov-Client-Public-Port': String(client.port ?? ''),
    'Gov-Client-Browser-JS-User-Agent': client.userAgent ?? '',
    'Gov-Client-Browser-Do-Not-Track': client.doNotTrack ? 'true' : 'false',
    'Gov-Vendor-Forwarded': `by=${pct(opts.vendorPublicIp ?? '')}&for=${pct(client.ip!.replace(/^::ffff:/, ''))}`,
    ...(opts.vendorPublicIp ? { 'Gov-Vendor-Public-IP': opts.vendorPublicIp } : {}),
    ...vendor,
  };
}

async function hmrcCall(tx: Tx, ctx: Ctx, opts: FilingOptions, c: any, client: ClientInfo, method: 'GET' | 'POST', path: string, body?: unknown) {
  const token = await hmrcToken(tx, opts, c);
  return call(opts, c.environment, 'hmrc', `${API.hmrc[c.environment as FilingEnv]}/organisations/vat/${c.identifier}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.hmrc.1.0+json', ...(body ? { 'content-type': 'application/json' } : {}),
      ...fraudHeaders(ctx, opts, client) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
const NOT_FOUND = (a: Answer) => a.status === 404 && a.body?.code === 'NOT_FOUND';
const dateOnly = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

// ---------------------------------------------------------------------------
// HMRC: obligations, returns, liabilities, payments
// ---------------------------------------------------------------------------

/** The VAT periods HMRC expects returns for, with the BAATS return filed for each. */
export async function hmrcObligations(tx: Tx, ctx: Ctx, opts: FilingOptions, companyId: string, client: ClientInfo, q: { from?: string; to?: string; status?: 'O' | 'F' }) {
  await authorize(tx, ctx, 'fin.report.read', { unitId: companyId });
  const c = await liveConnection(tx, companyId, 'hmrc');
  const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
  const a = await hmrcCall(tx, ctx, opts, c, client, 'GET', `/obligations?${qs}`);
  if (NOT_FOUND(a)) return [];
  if (!a.ok) throw new ValidationError(`HMRC did not give the obligations: ${reasons(a.body)}`);
  const local = await many(tx, 'SELECT id, period_from, period_to, period_key, submission_id, filed_ref, net_payable FROM fin.vat_returns WHERE company_id = $1', [companyId]);
  return (a.body.obligations ?? []).map((o: any) => {
    const r = local.find((x) => x.period_key === o.periodKey || (dateOnly(x.period_from) === o.start && dateOnly(x.period_to) === o.end));
    return { ...o, vatReturn: r ? { id: r.id, filedRef: r.filed_ref, netPayable: Number(r.net_payable), submitted: !!r.submission_id } : null };
  });
}

/** The nine boxes BAATS would send for an obligation, before the user declares them. */
export async function hmrcPreview(tx: Tx, ctx: Ctx, opts: FilingOptions, companyId: string, client: ClientInfo, periodKey: string) {
  const ob = await openObligation(tx, ctx, opts, companyId, client, periodKey);
  const kept = await keptReturn(tx, companyId, ob);
  const r = kept ? { boxes: kept.boxes } : await computeVatReturn(tx, ctx, companyId, ob.start, ob.end);
  return { obligation: ob, body: mtdBody(r as any, periodKey), alreadyFiledInBaats: !!kept,
    declaration: 'When you submit this VAT information you are making a legal declaration that the information is true and complete. A false declaration can result in prosecution.' };
}

async function openObligation(tx: Tx, ctx: Ctx, opts: FilingOptions, companyId: string, client: ClientInfo, periodKey: string) {
  if (!/^[A-Z0-9#]{4}$/.test(periodKey)) throw new ValidationError('the period key has 4 characters, as HMRC shows it for the obligation (for example 26A1)');
  const list = await hmrcObligations(tx, ctx, opts, companyId, client, { status: 'O' });
  const ob = list.find((o: any) => o.periodKey === periodKey);
  if (!ob) throw new ValidationError(`HMRC has no open VAT obligation with the period key ${periodKey}`);
  return ob as { periodKey: string; start: string; end: string; due: string };
}
async function keptReturn(tx: Tx, companyId: string, ob: { start: string; end: string }) {
  const r = await one(tx, 'SELECT * FROM fin.vat_returns WHERE company_id = $1 AND period_from = $2 AND period_to = $3', [companyId, ob.start, ob.end]);
  if (r?.submission_id) throw new ConflictError('this VAT return has already been sent to HMRC');
  return r;
}

/**
 * File the VAT return for an open obligation with HMRC. The return is posted in
 * BAATS first (or the one already posted for the period is used); if HMRC turns
 * it down, the posting is undone and the refusal is kept.
 */
export async function hmrcSubmit(tx: Tx, ctx: Ctx, opts: FilingOptions, companyId: string, client: ClientInfo, input: { periodKey: string; declaration: boolean }) {
  await authorize(tx, ctx, 'fin.tax.manage', { unitId: companyId });
  if (input.declaration !== true) throw new ValidationError('the user must declare that the return is true and complete before it is sent');
  const ob = await openObligation(tx, ctx, opts, companyId, client, input.periodKey);
  const c = await liveConnection(tx, companyId, 'hmrc');
  let vr = await keptReturn(tx, companyId, ob);
  await tx.query('SAVEPOINT mtd_submit');
  let boxes = vr?.boxes;
  if (!vr) {
    try {
      vr = await fileVatReturn(tx, ctx, companyId, ob.start, ob.end);
      boxes = vr.boxes;
    } catch (e) {
      // A nil return still has to be filed with HMRC; there is nothing to post.
      if (!(e instanceof ValidationError && /no VAT to declare/.test(e.message))) throw e;
      boxes = (await computeVatReturn(tx, ctx, companyId, ob.start, ob.end)).boxes;
    }
  }
  const body = mtdBody({ boxes } as any, input.periodKey);
  const a = await hmrcCall(tx, ctx, opts, c, client, 'POST', '/returns', body);
  if (!a.ok) {
    await tx.query('ROLLBACK TO SAVEPOINT mtd_submit');
    const s = await record(tx, ctx, c, 'vat_return', input.periodKey, body, a, false, null);
    return { status: 'rejected' as const, submission: s, message: reasons(a.body), vatReturn: null };
  }
  await tx.query('RELEASE SAVEPOINT mtd_submit');
  const s = await record(tx, ctx, c, 'vat_return', input.periodKey, body, a, true, String(a.body.formBundleNumber ?? ''), { vatReturnId: vr?.id });
  const updated = vr ? await one(tx, `UPDATE fin.vat_returns SET period_key = $2, submission_id = $3, filed_ref = coalesce(filed_ref, $4) WHERE id = $1
      RETURNING id, period_from, period_to, net_payable, filed_ref, period_key`, [vr.id, input.periodKey, s.id, `HMRC ${a.body.formBundleNumber}`]) : null;
  return { status: 'accepted' as const, submission: s, receipt: a.body, vatReturn: updated };
}

/** A return as HMRC holds it. */
export async function hmrcViewReturn(tx: Tx, ctx: Ctx, opts: FilingOptions, companyId: string, client: ClientInfo, periodKey: string) {
  await authorize(tx, ctx, 'fin.report.read', { unitId: companyId });
  const c = await liveConnection(tx, companyId, 'hmrc');
  const a = await hmrcCall(tx, ctx, opts, c, client, 'GET', `/returns/${encodeURIComponent(periodKey)}`);
  if (!a.ok) throw new ValidationError(`HMRC did not give the return: ${reasons(a.body)}`);
  return a.body;
}

/** What HMRC says the company owes, and what it has paid. */
export async function hmrcAccount(tx: Tx, ctx: Ctx, opts: FilingOptions, companyId: string, client: ClientInfo, from: string, to: string) {
  await authorize(tx, ctx, 'fin.report.read', { unitId: companyId });
  const c = await liveConnection(tx, companyId, 'hmrc');
  const qs = `?from=${from}&to=${to}`;
  const l = await hmrcCall(tx, ctx, opts, c, client, 'GET', `/liabilities${qs}`);
  if (!l.ok && !NOT_FOUND(l)) throw new ValidationError(`HMRC did not give the liabilities: ${reasons(l.body)}`);
  const p = await hmrcCall(tx, ctx, opts, c, client, 'GET', `/payments${qs}`);
  if (!p.ok && !NOT_FOUND(p)) throw new ValidationError(`HMRC did not give the payments: ${reasons(p.body)}`);
  return { from, to, liabilities: l.ok ? l.body.liabilities ?? [] : [], payments: p.ok ? p.body.payments ?? [] : [] };
}

// ---------------------------------------------------------------------------
// FBR and IRP: e-invoices
// ---------------------------------------------------------------------------

async function irpSession(tx: Tx, opts: FilingOptions, c: any): Promise<{ token: string; sek: Buffer }> {
  if (c.access_sealed && c.access_expires && new Date(c.access_expires) > new Date()) {
    const s = JSON.parse(open(opts.secretKey, c.access_sealed));
    return { token: s.token, sek: Buffer.from(s.sek, 'base64') };
  }
  const secret = JSON.parse(open(opts.secretKey, c.secret_sealed));
  const appKey = randomBytes(32);
  const pub = c.environment === 'standin' ? irpStandinPublicKey() : c.settings.publicKey;
  const payload = Buffer.from(JSON.stringify({ UserName: c.settings.username, Password: secret.password, AppKey: appKey.toString('base64'), ForceRefreshAccessToken: false })).toString('base64');
  const data = publicEncrypt({ key: pub, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(payload)).toString('base64');
  const a = await call(opts, c.environment, 'irp', `${irpBase(c)}/eivital/v1.04/auth`, {
    method: 'POST', headers: { 'content-type': 'application/json', client_id: c.settings.clientId, client_secret: secret.clientSecret, Gstin: c.identifier },
    body: JSON.stringify({ Data: data }),
  });
  if (!a.ok || a.body?.Status !== 1) throw new ValidationError(`the IRP refused the sign-in: ${reasons(a.body)}`);
  const sek = aesEcb(appKey, Buffer.from(a.body.Data.Sek, 'base64'), true);
  const expires = a.body.Data.TokenExpiry ? new Date(String(a.body.Data.TokenExpiry).replace(' ', 'T') + '+05:30') : new Date(Date.now() + 3600_000);
  await tx.query(`UPDATE fin.tax_connections SET status = 'connected', connected_at = coalesce(connected_at, now()), access_sealed = $2, access_expires = $3 WHERE id = $1`,
    [c.id, seal(opts.secretKey, JSON.stringify({ token: a.body.Data.AuthToken, sek: sek.toString('base64') })), new Date(expires.getTime() - 300_000)]);
  return { token: a.body.Data.AuthToken, sek };
}
const irpBase = (c: any) => (c.environment === 'production' ? c.settings.baseUrl : API.irp[c.environment as FilingEnv]);

/** FBR sandbox scenarios: which of FBR's test cases an invoice is. */
function fbrScenario(j: any): string {
  const t = j.items?.[0]?.saleType ?? '';
  if (/Exports/.test(t)) return 'SN006';
  if (/Exempt/.test(t)) return 'SN006';
  return j.buyerRegistrationType === 'Registered' ? 'SN001' : 'SN002';
}

/**
 * Send an issued e-invoice to the FBR (Pakistan) or the IRP (India). On success
 * the e-invoice is accepted, with the FBR invoice number or the IRN as its
 * reference and the authority's QR code kept for printing.
 */
export async function sendEinvoice(tx: Tx, ctx: Ctx, opts: FilingOptions, einvoiceId: string) {
  const e = await one(tx, 'SELECT * FROM fin.einvoices WHERE id = $1 FOR UPDATE', [einvoiceId]);
  if (!e) throw new NotFoundError('e-invoice');
  await authorize(tx, ctx, 'fin.einvoice.manage', { unitId: e.company_id });
  const authority: Authority | null = e.profile.startsWith('pk-fbr') ? 'fbr' : e.profile.startsWith('in-irp') ? 'irp' : null;
  if (!authority) throw new ValidationError('only Pakistani (FBR) and Indian (IRP) e-invoices are sent this way');
  if (e.status === 'accepted') throw new ConflictError(`the e-invoice is already registered with ${NAME[authority]}`);
  const c = await liveConnection(tx, e.company_id, authority);
  const inv = await one(tx, 'SELECT no FROM fin.invoices WHERE id = $1', [e.invoice_id]);
  const doc = JSON.parse(e.xml);
  let a: Answer, accepted: boolean, receipt: string | null = null, qr: string | null = null, sent: unknown = doc, message = '';
  if (authority === 'fbr') {
    const token = JSON.parse(open(opts.secretKey, c.secret_sealed)).token;
    const sandbox = c.environment !== 'production';
    // E-invoices issued before 0.25.0 kept the NTN with its check digit.
    sent = { ...doc, sellerNTNCNIC: pkTaxId(doc.sellerNTNCNIC), buyerNTNCNIC: doc.buyerNTNCNIC ? pkTaxId(doc.buyerNTNCNIC) : '', ...(sandbox ? { scenarioId: fbrScenario(doc) } : {}) };
    a = await call(opts, c.environment, 'fbr', `${API.fbr[c.environment as FilingEnv]}/di_data/v1/di/postinvoicedata${sandbox ? '_sb' : ''}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(sent),
    });
    accepted = a.ok && a.body?.validationResponse?.statusCode === '00' && !!a.body.invoiceNumber;
    if (accepted) { receipt = String(a.body.invoiceNumber); qr = receipt; message = `FBR invoice ${receipt}`; }
  } else {
    let s = await irpSession(tx, opts, c);
    const secret = JSON.parse(open(opts.secretKey, c.secret_sealed));
    const send = () => call(opts, c.environment, 'irp', `${irpBase(c)}/eicore/v1.03/Invoice`, {
      method: 'POST', headers: { 'content-type': 'application/json', client_id: c.settings.clientId, client_secret: secret.clientSecret, Gstin: c.identifier,
        user_name: c.settings.username, AuthToken: s.token },
      body: JSON.stringify({ Data: aesEcb(s.sek, Buffer.from(JSON.stringify(doc))).toString('base64') }),
    });
    a = await send();
    if (a.body?.Status === 0 && (a.body.ErrorDetails ?? []).some((d: any) => d.ErrorCode === '1005')) {
      // The session ended early: sign in again once.
      await tx.query('UPDATE fin.tax_connections SET access_expires = NULL WHERE id = $1', [c.id]);
      s = await irpSession(tx, opts, { ...c, access_expires: null });
      a = await send();
    }
    accepted = a.ok && a.body?.Status === 1;
    if (accepted) {
      const d = JSON.parse(aesEcb(s.sek, Buffer.from(a.body.Data, 'base64'), true).toString('utf8'));
      a = { ...a, body: { ...a.body, Data: d } };
      receipt = d.Irn; qr = d.SignedQRCode; message = `IRN ${d.Irn}, acknowledgement ${d.AckNo} of ${d.AckDt}`;
    }
  }
  const sub = await record(tx, ctx, c, 'einvoice', inv?.no ?? e.id, sent, a, accepted, receipt, { einvoiceId });
  const why = accepted ? message : reasons(a.body);
  const row = await one(tx, `UPDATE fin.einvoices SET status = $2, asp_reference = coalesce($3, asp_reference), asp_message = $4, authority_qr = coalesce(authority_qr, $5),
      submitted_at = now(), attempts = attempts + 1 WHERE id = $1 RETURNING id, invoice_id, status, asp_reference, asp_message, authority_qr`,
    [einvoiceId, accepted ? 'accepted' : 'rejected', receipt, why, qr]);
  return { ...row, submission: sub, authority };
}

/** Send every issued FBR or IRP e-invoice of the company not yet accepted. */
export async function sendPendingEinvoices(tx: Tx, ctx: Ctx, opts: FilingOptions, companyId: string) {
  await authorize(tx, ctx, 'fin.einvoice.manage', { unitId: companyId });
  const list = await many(tx, `SELECT id FROM fin.einvoices WHERE company_id = $1 AND status IN ('generated','submitted')
                                 AND (profile LIKE 'pk-fbr%' OR profile LIKE 'in-irp%') ORDER BY created_at`, [companyId]);
  const results = [];
  for (const { id } of list) results.push(await sendEinvoice(tx, ctx, opts, id));
  return { sent: results.length, accepted: results.filter((r) => r.status === 'accepted').length, results };
}


// ---------------------------------------------------------------------------
// Trying a connection, and HMRC sandbox test businesses
// ---------------------------------------------------------------------------

export interface Check { name: string; ok: boolean; detail: string }

/** An HMRC application-restricted token (client credentials grant). */
async function hmrcAppToken(opts: FilingOptions, env: FilingEnv, clientId: string, clientSecret: string): Promise<string> {
  const a = await call(opts, env, 'hmrc', `${API.hmrc[env]}/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }).toString(),
  });
  if (!a.ok || !a.body?.access_token) throw new ValidationError(`HMRC did not accept the application's client ID and secret: ${reasons(a.body)}`);
  return a.body.access_token;
}

/**
 * HMRC's test service only: create a test business registered for VAT, with the
 * Create Test User API. Returns the VAT number to connect with and the user ID
 * and password to give on HMRC's sandbox sign-in page. Nothing is kept: these
 * are throwaway sandbox details. The HMRC application must be subscribed to the
 * Create Test User API.
 */
export async function hmrcCreateTestBusiness(tx: Tx, ctx: Ctx, opts: FilingOptions, companyId: string,
  input: { environment: 'sandbox' | 'standin'; clientId?: string; clientSecret?: string }) {
  await authorize(tx, ctx, 'fin.tax.manage', { unitId: companyId });
  const env = input.environment;
  if (env !== 'sandbox' && env !== 'standin') throw new ValidationError('test businesses exist only in HMRC\'s test service');
  const cid = input.clientId ?? (env === 'standin' ? STANDIN_CLIENT.clientId : opts.hmrc?.clientId);
  const cs = input.clientSecret ?? (env === 'standin' ? STANDIN_CLIENT.clientSecret : opts.hmrc?.clientSecret);
  if (!cid || !cs) throw new ValidationError('give the client ID and secret of the HMRC sandbox application first');
  const token = await hmrcAppToken(opts, env, cid, cs);
  const a = await call(opts, env, 'hmrc', `${API.hmrc[env]}/create-test-user/organisations`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.hmrc.1.0+json', 'content-type': 'application/json' },
    body: JSON.stringify({ serviceNames: ['mtd-vat'] }),
  });
  if (!a.ok || !a.body?.vrn) throw new ValidationError(`HMRC did not create a test business: ${reasons(a.body)} (is the application subscribed to the Create Test User API?)`);
  return { vrn: String(a.body.vrn), userId: String(a.body.userId), password: String(a.body.password), name: a.body.organisationDetails?.name ?? a.body.userFullName ?? '',
    signInHelp: 'On HMRC\'s sign-in page choose "Sign in with Government Gateway" and give this user ID and password; then grant BAATS ERP authority.' };
}

/** A sample sale for the FBR's validation service: one item at 18% to an unregistered buyer, which registers nothing. */
function fbrSample(c: any, ntn: string) {
  return {
    invoiceType: 'Sale Invoice', invoiceDate: new Date().toISOString().slice(0, 10),
    sellerNTNCNIC: ntn, sellerBusinessName: c?.legal_name ?? 'BAATS test', sellerProvince: c?.province || 'Sindh', sellerAddress: [c?.street, c?.city].filter(Boolean).join(', ') || 'Karachi',
    buyerNTNCNIC: '', buyerBusinessName: 'Walk-in customer (connection test)', buyerProvince: c?.province || 'Sindh', buyerAddress: c?.city || 'Karachi', buyerRegistrationType: 'Unregistered',
    invoiceRefNo: '',
    items: [{ hsCode: '0101.2100', productDescription: 'Connection test item', rate: '18%', uoM: 'Numbers, pieces, units', quantity: 1, totalValues: 1180,
      valueSalesExcludingST: 1000, fixedNotifiedValueOrRetailPrice: 0, salesTaxApplicable: 180, salesTaxWithheldAtSource: 0, extraTax: '', furtherTax: 0,
      sroScheduleNo: '', fedPayable: 0, discount: 0, saleType: 'Goods at standard rate (default)', sroItemSerialNo: '' }],
  };
}

/**
 * Try a connection without filing anything: each step says what the authority
 * answered. HMRC: the application's credentials, the fraud prevention headers
 * (test service only, with HMRC's Test Fraud Prevention Headers API) and, once
 * signed in, the VAT obligations. FBR: the token on a reference list, then a
 * sample invoice through the validation service (not registered). IRP: a fresh
 * sign-in, then the company's own GSTIN details.
 */
export async function testConnection(tx: Tx, ctx: Ctx, opts: FilingOptions, id: string, client: ClientInfo) {
  const c = await connection(tx, id);
  await authorize(tx, ctx, 'fin.tax.manage', { unitId: c.company_id });
  if (c.status === 'retired') throw new ConflictError('the connection is closed');
  const env = c.environment as FilingEnv;
  const checks: Check[] = [];
  const step = async (name: string, fn: () => Promise<string>) => {
    try { checks.push({ name, ok: true, detail: await fn() }); return true; } catch (e) { checks.push({ name, ok: false, detail: (e as Error).message }); return false; }
  };
  if (c.authority === 'hmrc') {
    const secret = JSON.parse(open(opts.secretKey, c.secret_sealed));
    let appToken = '';
    await step('Application client ID and secret', async () => { appToken = await hmrcAppToken(opts, env, c.settings.clientId, secret.clientSecret); return 'HMRC issued an application token'; });
    if (appToken && env !== 'production') await step('Fraud prevention headers', async () => {
      const a = await call(opts, env, 'hmrc', `${API.hmrc[env]}/test/fraud-prevention-headers/validate`, {
        method: 'GET', headers: { authorization: `Bearer ${appToken}`, accept: 'application/vnd.hmrc.1.0+json', ...fraudHeaders(ctx, opts, client) } });
      if (!a.ok) throw new Error(`HMRC could not check them: ${reasons(a.body)} (is the application subscribed to the Test Fraud Prevention Headers API?)`);
      const list = (k: string) => (a.body[k] ?? []).map((e: any) => `${(e.headers ?? []).join(', ')}: ${e.message}`);
      const errs = list('errors'), warns = list('warnings');
      if (a.body.code === 'INVALID_HEADERS' || errs.length) throw new Error(`${a.body.message ?? 'invalid'}: ${errs.join('; ')}`);
      return `${a.body.message ?? a.body.code}${warns.length ? ` (warnings: ${warns.join('; ')})` : ''}`;
    });
    if (c.status === 'connected') await step('VAT obligations', async () => {
      const a = await hmrcCall(tx, ctx, opts, c, client, 'GET', `/obligations?from=${new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`);
      if (NOT_FOUND(a)) return 'signed in; HMRC lists no obligations in the last year';
      if (!a.ok) throw new Error(reasons(a.body));
      const obs = a.body.obligations ?? [];
      return `signed in; ${obs.length} obligation(s), ${obs.filter((o: any) => o.status === 'O').length} open`;
    });
    else checks.push({ name: 'VAT obligations', ok: false, detail: 'sign in to HMRC to try this' });
  } else if (c.authority === 'fbr') {
    const token = JSON.parse(open(opts.secretKey, c.secret_sealed)).token;
    const sandbox = env !== 'production';
    await step('Security token', async () => {
      const a = await call(opts, env, 'fbr', `${API.fbr[env]}/pdi/v1/provinces`, { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
      if (a.status === 401 || a.status === 403) throw new Error('the FBR refused the security token');
      if (!a.ok) throw new Error(`the FBR answered ${a.status}: ${reasons(a.body)}`);
      return `the FBR accepted the token (${Array.isArray(a.body) ? a.body.length : 0} provinces listed)`;
    });
    await step('Sample invoice (validated, not registered)', async () => {
      const co = await one(tx, 'SELECT * FROM fin.companies WHERE unit_id = $1', [c.company_id]);
      const sample = { ...fbrSample(co, c.identifier), ...(sandbox ? { scenarioId: 'SN002' } : {}) };
      const a = await call(opts, env, 'fbr', `${API.fbr[env]}/di_data/v1/di/validateinvoicedata${sandbox ? '_sb' : ''}`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(sample) });
      if (!a.ok || a.body?.validationResponse?.statusCode !== '00') throw new Error(`turned down: ${reasons(a.body)}`);
      return 'the FBR validated a sample sale (scenario SN002)';
    });
  } else {
    const sess: { v?: { token: string; sek: Buffer } } = {};
    await step('Sign-in (user, password, client ID and secret, public key)', async () => {
      await tx.query('UPDATE fin.tax_connections SET access_expires = NULL WHERE id = $1', [c.id]);
      sess.v = await irpSession(tx, opts, { ...c, access_expires: null });
      return 'the IRP signed the company in and gave a session key';
    });
    if (sess.v) await step('GSTIN details', async () => {
      const secret = JSON.parse(open(opts.secretKey, c.secret_sealed));
      const a = await call(opts, env, 'irp', `${irpBase(c)}/eivital/v1.04/Master/gstin/${c.identifier}`, {
        method: 'GET', headers: { client_id: c.settings.clientId, client_secret: secret.clientSecret, Gstin: c.identifier, user_name: c.settings.username, AuthToken: sess.v!.token } });
      if (!a.ok || a.body?.Status !== 1) throw new Error(reasons(a.body));
      const d = JSON.parse(aesEcb(sess.v!.sek, Buffer.from(a.body.Data, 'base64'), true).toString('utf8'));
      return `${d.LegalName ?? d.TradeName ?? c.identifier}, status ${d.Status ?? 'unknown'}`;
    });
  }
  return { authority: c.authority, environment: env, ok: checks.every((x) => x.ok), checks };
}
