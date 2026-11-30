import { createPublicKey, randomUUID } from 'node:crypto';
import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Tx } from '../core/db.ts';
import { authorize } from '../iam/authz.ts';
import { open, seal } from '../ai/secrets.ts';
import { companyPack } from './country.ts';
import { FIRST_PIH, type ZatcaModel } from './zatca.ts';
import { certInfo, makeCsr, newKey, type ZatcaEnv } from './zatca_pki.ts';
import { stampZatca } from './zatca_sign.ts';
import { standinFetch } from './zatca_standin.ts';

/**
 * Onboarding an e-invoicing unit with ZATCA, and sending invoices to it.
 *
 *   1. create     a key and a signing request for the unit (kept on the server)
 *   2. compliance the one-time password from the Fatoora portal buys the
 *                 compliance certificate (CSID)
 *   3. checks     sample invoices of each kind the unit issues are signed with it
 *                 and checked by ZATCA (standard and simplified, invoice and
 *                 credit note)
 *   4. production the production certificate; from now on every Saudi
 *                 e-invoice of the company is stamped with it
 *   5. submit     standard invoices are sent for clearance before they go to the
 *                 buyer, simplified ones are reported within 24 hours
 *
 * Each step reads what it needs, calls ZATCA, then writes the answer.
 */

export const ZATCA_BASE: Record<Exclude<ZatcaEnv, 'standin'>, string> = {
  sandbox: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal',
  simulation: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation',
  production: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/core',
};
export const STANDIN_BASE = 'https://zatca-standin.baats.local';

export interface ZatcaOptions {
  secretKey: Buffer | null;
  fetchImpl?: typeof fetch;
  /** The trial console and tests: allow units against the built-in stand-in. */
  allowStandin?: boolean;
  now?: () => Date;
}

const baseOf = (env: ZatcaEnv) => (env === 'standin' ? STANDIN_BASE : ZATCA_BASE[env]);
function fetcher(opts: ZatcaOptions, env: ZatcaEnv): typeof fetch {
  if (env === 'standin') {
    if (!opts.allowStandin) throw new ValidationError('the ZATCA stand-in is only for the trial console and tests');
    return standinFetch(STANDIN_BASE, opts.fetchImpl ?? fetch);
  }
  return opts.fetchImpl ?? fetch;
}

export interface ZatcaAnswer { ok: boolean; status: number; body: any }
async function call(opts: ZatcaOptions, env: ZatcaEnv, path: string, headers: Record<string, string>, body: unknown): Promise<ZatcaAnswer> {
  let r: Response;
  try {
    r = await fetcher(opts, env)(baseOf(env) + path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', accept: 'application/json', 'accept-version': 'V2', 'accept-language': 'en', ...headers }, body: JSON.stringify(body) });
  } catch (e) {
    throw new ValidationError(`ZATCA could not be reached (${(e as Error).message}); try again later`);
  }
  const text = await r.text();
  let json: any; try { json = text ? JSON.parse(text) : {}; } catch { json = { message: text.slice(0, 300) }; }
  return { ok: r.ok, status: r.status, body: json };
}
const basic = (token: string, secret: string) => `Basic ${Buffer.from(`${token}:${secret}`).toString('base64')}`;
/** ZATCA's reasons, joined. */
export function reasons(b: any): string {
  const v = b?.validationResults;
  const list = [...(v?.errorMessages ?? []), ...(b?.errors ?? [])].map((e: any) => `${e.code ? `${e.code}: ` : ''}${e.message ?? e}`);
  return (list.length ? list.join('; ') : String(b?.message ?? b?.dispositionMessage ?? 'no reason given')).slice(0, 1000);
}

const VIEW = `id, company_id, name, serial, environment, branch, industry, invoice_types, status, compliance_request_id, checks,
  production_request_id, certificate_expires, created_at, activated_at`;

export async function listDevices(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'fin.report.read', { unitId: companyId });
  return many(tx, `SELECT ${VIEW} FROM fin.zatca_devices WHERE company_id = $1 ORDER BY created_at DESC`, [companyId]);
}

async function device(tx: Tx, id: string, lock = false) {
  const d = await one(tx, `SELECT * FROM fin.zatca_devices WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!d) throw new NotFoundError('e-invoicing unit');
  return d;
}

/** Step 1: the unit's key and signing request, from the company's ZATCA details. */
export async function createDevice(tx: Tx, ctx: Ctx, opts: ZatcaOptions, companyId: string, input: { name: string; environment: ZatcaEnv; branch?: string; industry: string }) {
  await authorize(tx, ctx, 'fin.company.manage', { unitId: companyId });
  if ((await companyPack(tx, companyId)).einvoice !== 'zatca') throw new ValidationError('ZATCA onboarding is for Saudi companies');
  if (input.environment === 'standin' && !opts.allowStandin) throw new ValidationError('the ZATCA stand-in is only for the trial console and tests');
  if (!opts.secretKey) throw new ValidationError('this server has no secret key (BAATS_SECRET_KEY), so it cannot keep the unit\'s private key');
  const c = await one(tx, 'SELECT * FROM fin.companies WHERE unit_id = $1', [companyId]);
  if (!/^3\d{13}3$/.test(c.tax_registration_no ?? '')) throw new ValidationError('set the company VAT number (15 digits, starting and ending with 3) first');
  if (!c.street || !c.city) throw new ValidationError('set the company address (Finance: setup, e-invoice details) first');
  if (await one(tx, `SELECT 1 FROM fin.zatca_devices WHERE company_id = $1 AND status <> 'retired'`, [companyId]))
    throw new ConflictError('the company already has an e-invoicing unit; retire it before onboarding another');
  const serial = `1-BAATS|2-ERP|3-${randomUUID()}`;
  const key = newKey();
  const csr = makeCsr(key.privatePem, { env: input.environment, commonName: input.name, organisation: c.legal_name, branch: input.branch ?? c.city,
    serial, vatNumber: c.tax_registration_no, invoiceTypes: '1100', address: [c.building_no, c.street, c.district, c.city].filter(Boolean).join(' '), industry: input.industry });
  return one(tx, `INSERT INTO fin.zatca_devices (tenant_id, company_id, name, serial, environment, branch, industry, private_key_sealed, csr, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${VIEW}, csr`,
    [companyId, input.name, serial, input.environment, input.branch ?? c.city, input.industry, seal(opts.secretKey, key.privatePem), csr, ctx.userId]);
}

/** Step 2: exchange the one-time password for the compliance certificate. */
export async function requestCompliance(tx: Tx, ctx: Ctx, opts: ZatcaOptions, deviceId: string, otp: string) {
  const run = <T>(fn: (q: Tx) => Promise<T>) => fn(tx);
  if (!/^\d{6}$/.test(otp)) throw new ValidationError('the one-time password from the Fatoora portal has 6 digits');
  const d = await run(async (tx) => {
    const d = await device(tx, deviceId);
    await authorize(tx, ctx, 'fin.company.manage', { unitId: d.company_id });
    if (d.status !== 'new') throw new ConflictError('this unit already has its compliance certificate');
    return d;
  });
  const a = await call(opts, d.environment, '/compliance', { otp }, { csr: Buffer.from(d.csr).toString('base64') });
  if (!a.ok || !a.body?.binarySecurityToken) throw new ValidationError(`ZATCA refused the signing request: ${reasons(a.body)}`);
  return run(async (tx) => one(tx, `UPDATE fin.zatca_devices SET status = 'compliance', compliance_request_id = $2, compliance_certificate = $3, compliance_secret_sealed = $4
      WHERE id = $1 AND status = 'new' RETURNING ${VIEW}`,
    [deviceId, String(a.body.requestID), Buffer.from(a.body.binarySecurityToken, 'base64').toString('utf8'), seal(opts.secretKey, a.body.secret)]));
}

/** Sample documents for the compliance checks: one of each kind the unit issues, chained to one another. */
async function samples(tx: Tx, companyId: string): Promise<{ label: string; model: ZatcaModel }[]> {
  const c = await one(tx, 'SELECT * FROM fin.companies WHERE unit_id = $1', [companyId]);
  const seller = { name: c.legal_name, vat: c.tax_registration_no, crn: c.trade_licence_no, street: c.street, building: c.building_no, district: c.district,
    city: c.city, postal: c.postal_code, ctry: 'SA' };
  const buyer = { name: 'Compliance Check Buyer', vat: '399999999900003', crn: '1010010000', street: 'Prince Sultan Street', building: '2322', district: 'Al Murabba',
    city: 'Riyadh', postal: '23333', ctry: 'SA' };
  const walkin = { name: 'Walk-in customer', vat: null, crn: null, street: null, building: null, district: null, city: null, postal: null, ctry: 'SA' };
  const date = new Date().toISOString().slice(0, 10);
  const model = (no: string, standard: boolean, credit: boolean): ZatcaModel => ({
    no, date, supply: date, credit, typeName: `0${standard ? 1 : 2}00000`, standard, cur: 'SAR', rate: 1, notes: null,
    reason: credit ? 'Goods returned' : null, orig: credit ? { no: 'CHK-1', date } : null, seller, buyer: (standard ? buyer : walkin) as any,
    subs: [{ cat: 'S', rate: 15, base: 100, tax: 15, code: null, reason: null }],
    lines: [{ k: 1, qty: 1, unit: 'PCE', net: 100, vat: 15, name: 'Compliance check item', cat: 'S', rate: 15, price: 100, code: null, reason: null }],
    totals: { lineExt: 100, tax: 15, taxIncl: 115, payable: 115, taxSar: 15, totalSar: 115 },
  });
  return [
    { label: 'standard invoice', model: model('CHK-1', true, false) },
    { label: 'standard credit note', model: model('CHK-2', true, true) },
    { label: 'simplified invoice', model: model('CHK-3', false, false) },
    { label: 'simplified credit note', model: model('CHK-4', false, true) },
  ];
}

/** Step 3: sign the sample documents with the compliance certificate and have ZATCA check each. */
export async function runComplianceChecks(tx: Tx, ctx: Ctx, opts: ZatcaOptions, deviceId: string) {
  const run = <T>(fn: (q: Tx) => Promise<T>) => fn(tx);
  const { d, docs } = await run(async (tx) => {
    const d = await device(tx, deviceId);
    await authorize(tx, ctx, 'fin.company.manage', { unitId: d.company_id });
    if (!['compliance', 'checked'].includes(d.status)) throw new ConflictError(d.status === 'new' ? 'get the compliance certificate first' : 'the unit is already in production');
    return { d, docs: await samples(tx, d.company_id) };
  });
  const privatePem = open(opts.secretKey, d.private_key_sealed);
  const auth = basic(Buffer.from(d.compliance_certificate).toString('base64'), open(opts.secretKey, d.compliance_secret_sealed));
  const checks: { label: string; passed: boolean; status: string; messages: string }[] = [];
  let pih = FIRST_PIH;
  for (const [i, s] of docs.entries()) {
    const uuid = randomUUID();
    const st = stampZatca(s.model, { uuid, counter: i + 1, pih, time: new Date().toISOString().slice(11, 19) }, { privatePem, certificate: d.compliance_certificate });
    pih = st.hash;
    const a = await call(opts, d.environment, '/compliance/invoices', { authorization: auth }, { invoiceHash: st.hash, uuid, invoice: Buffer.from(st.xml).toString('base64') });
    const status = a.body?.clearanceStatus ?? a.body?.reportingStatus ?? `HTTP ${a.status}`;
    checks.push({ label: s.label, passed: a.ok && ['CLEARED', 'REPORTED'].includes(status), status, messages: a.ok ? warnings(a.body) : reasons(a.body) });
  }
  const passed = checks.every((c) => c.passed);
  return run(async (tx) => one(tx, `UPDATE fin.zatca_devices SET checks = $2, status = CASE WHEN $3 THEN 'checked' ELSE status END WHERE id = $1 RETURNING ${VIEW}`,
    [deviceId, JSON.stringify(checks), passed]));
}
const warnings = (b: any) => (b?.validationResults?.warningMessages ?? []).map((w: any) => `${w.code}: ${w.message}`).join('; ');

/** Step 4: the production certificate. From now on the company's e-invoices are stamped with it. */
export async function requestProduction(tx: Tx, ctx: Ctx, opts: ZatcaOptions, deviceId: string) {
  const run = <T>(fn: (q: Tx) => Promise<T>) => fn(tx);
  const d = await run(async (tx) => {
    const d = await device(tx, deviceId);
    await authorize(tx, ctx, 'fin.company.manage', { unitId: d.company_id });
    if (d.status !== 'checked') throw new ConflictError(d.status === 'active' ? 'the unit is already in production' : 'the compliance checks must all pass first');
    return d;
  });
  const a = await call(opts, d.environment, '/production/csids',
    { authorization: basic(Buffer.from(d.compliance_certificate).toString('base64'), open(opts.secretKey, d.compliance_secret_sealed)) },
    { compliance_request_id: d.compliance_request_id });
  if (!a.ok || !a.body?.binarySecurityToken) throw new ValidationError(`ZATCA did not issue the production certificate: ${reasons(a.body)}`);
  const cert = Buffer.from(a.body.binarySecurityToken, 'base64').toString('utf8');
  const info = certInfo(cert);
  // ZATCA's developer portal answers every request with the same sample production certificate
  // (another VAT number, another key). Invoices stamped with it never verify, so keep the unit at
  // "checked" rather than let it stamp real invoices.
  const ours = createPublicKey(open(opts.secretKey, d.private_key_sealed)).export({ type: 'spki', format: 'der' }) as Buffer;
  if (!ours.equals(info.publicKeyDer)) {
    throw new ValidationError(d.environment === 'sandbox'
      ? 'the ZATCA developer portal returned its sample production certificate, which is not for this unit\'s key. The unit passed the compliance checks; to clear and report invoices, onboard a unit in the simulation environment (OTP from the Fatoora simulation portal) or in production'
      : 'ZATCA returned a production certificate for a different key than this unit\'s; the unit was not activated');
  }
  return run(async (tx) => one(tx, `UPDATE fin.zatca_devices SET status = 'active', production_request_id = $2, production_certificate = $3, production_secret_sealed = $4,
      certificate_expires = $5, activated_at = now() WHERE id = $1 AND status = 'checked' RETURNING ${VIEW}`,
    [deviceId, String(a.body.requestID), cert, seal(opts.secretKey, a.body.secret), info.notAfter]));
}

export async function retireDevice(tx: Tx, ctx: Ctx, deviceId: string) {
  const d = await device(tx, deviceId, true);
  await authorize(tx, ctx, 'fin.company.manage', { unitId: d.company_id });
  if (d.status === 'retired') throw new ConflictError('the unit is already retired');
  return one(tx, `UPDATE fin.zatca_devices SET status = 'retired' WHERE id = $1 RETURNING ${VIEW}`, [deviceId]);
}

/** The signer for a company's new e-invoices: its unit in production, if it has one. */
export async function activeSigner(tx: Tx, opts: ZatcaOptions | undefined, companyId: string) {
  const d = await one(tx, `SELECT * FROM fin.zatca_devices WHERE company_id = $1 AND status = 'active'`, [companyId]);
  if (!d) return null;
  if (!opts?.secretKey) throw new ValidationError('this server has no secret key, so it cannot stamp the e-invoice with the unit\'s key');
  if (d.certificate_expires && new Date(d.certificate_expires) < (opts.now?.() ?? new Date())) throw new ValidationError('the unit\'s ZATCA certificate has expired; onboard the unit again');
  return { deviceId: d.id as string, privatePem: open(opts.secretKey, d.private_key_sealed), certificate: d.production_certificate as string };
}

/**
 * Step 5: send one stamped e-invoice. Standard invoices go for clearance (ZATCA
 * returns the cleared invoice, which is what the buyer gets); simplified ones are
 * reported. A refusal is kept with ZATCA's reasons; fix the cause and issue a
 * credit note and a new invoice.
 */
export async function submit(tx: Tx, ctx: Ctx, opts: ZatcaOptions, einvoiceId: string) {
  const run = <T>(fn: (q: Tx) => Promise<T>) => fn(tx);
  const { e, d } = await run(async (tx) => {
    const e = await one(tx, 'SELECT * FROM fin.einvoices WHERE id = $1', [einvoiceId]);
    if (!e) throw new NotFoundError('e-invoice');
    await authorize(tx, ctx, 'fin.einvoice.manage', { unitId: e.company_id });
    if (!e.stamped) throw new ValidationError('this e-invoice was issued before the company was onboarded with ZATCA, so it cannot be sent');
    if (['cleared', 'reported'].includes(e.zatca_status)) throw new ConflictError(`the e-invoice is already ${e.zatca_status}`);
    return { e, d: await device(tx, e.device_id) };
  });
  // Invoices go in chain order: an earlier one still waiting is sent first.
  const clearance = e.submission === 'clearance';
  const a = await call(opts, d.environment, clearance ? '/invoices/clearance/single' : '/invoices/reporting/single',
    { authorization: basic(Buffer.from(d.production_certificate).toString('base64'), open(opts.secretKey, d.production_secret_sealed)), 'clearance-status': clearance ? '1' : '0' },
    { invoiceHash: e.invoice_hash, uuid: e.uuid, invoice: Buffer.from(e.xml).toString('base64') });
  const status = a.ok && (a.body?.clearanceStatus === 'CLEARED' || a.body?.reportingStatus === 'REPORTED') ? (clearance ? 'cleared' : 'reported')
    : a.status >= 500 || a.status === 429 ? 'pending' : 'rejected';
  const cleared = status === 'cleared' && a.body?.clearedInvoice ? Buffer.from(a.body.clearedInvoice, 'base64').toString('utf8') : null;
  const message = status === 'rejected' || status === 'pending' ? reasons(a.body) : warnings(a.body) || null;
  return run(async (tx) => one(tx, `UPDATE fin.einvoices SET zatca_status = $2, zatca_response = $3, cleared_xml = coalesce(cleared_xml, $4), submitted_at = now(),
      attempts = attempts + 1, status = CASE $2 WHEN 'pending' THEN status WHEN 'rejected' THEN 'rejected' ELSE 'accepted' END, asp_message = $5
      WHERE id = $1 RETURNING id, invoice_id, uuid, submission, zatca_status, asp_message, attempts, submitted_at, cleared_xml IS NOT NULL AS has_cleared_xml`,
    [einvoiceId, status, JSON.stringify({ httpStatus: a.status, ...a.body, clearedInvoice: undefined }), cleared, message]));
}

/** Send every stamped e-invoice of the company still waiting, oldest first (simplified invoices must be reported within 24 hours). */
export async function submitPending(tx: Tx, ctx: Ctx, opts: ZatcaOptions, companyId: string) {
  const run = <T>(fn: (q: Tx) => Promise<T>) => fn(tx);
  const ids = await run(async (tx) => {
    await authorize(tx, ctx, 'fin.einvoice.manage', { unitId: companyId });
    return (await many(tx, `SELECT id FROM fin.einvoices WHERE company_id = $1 AND stamped AND zatca_status = 'pending' ORDER BY counter LIMIT 200`, [companyId])).map((r) => r.id as string);
  });
  const out = { sent: 0, cleared: 0, reported: 0, rejected: 0, pending: 0 };
  for (const id of ids) {
    const r = await submit(tx, ctx, opts, id);
    out.sent++; out[r.zatca_status as 'cleared' | 'reported' | 'rejected' | 'pending']++;
    if (r.zatca_status === 'pending') break; // ZATCA is not answering; try again later
  }
  return out;
}

/** The invoice as ZATCA cleared it (with ZATCA's stamp): what a standard invoice's buyer receives. */
export async function clearedXml(tx: Tx, ctx: Ctx, einvoiceId: string) {
  const e = await one(tx, 'SELECT company_id, cleared_xml, submission FROM fin.einvoices WHERE id = $1', [einvoiceId]);
  if (!e) throw new NotFoundError('e-invoice');
  await authorize(tx, ctx, 'fin.report.read', { unitId: e.company_id });
  if (!e.cleared_xml) throw new ConflictError(e.submission === 'clearance' ? 'the invoice is not cleared yet' : 'only standard invoices are cleared');
  return e.cleared_xml as string;
}
