import { createECDH, createHash, createHmac, createPrivateKey, createPublicKey, timingSafeEqual, type KeyObject } from 'node:crypto';
import * as der from '../core/der.ts';
import { certDetails, certInfo, issueCertificate, issueFor, readCsr } from './zatca_pki.ts';
import { checkStamp } from './zatca_sign.ts';

/**
 * A stand-in for ZATCA's e-invoicing API (Fatoora), for the trial console and
 * the tests: it issues compliance and production certificates (CSIDs) for
 * signing requests, and checks submitted invoices the way the real one does in
 * outline: the certificate is one it issued, the hash, signature, certificate
 * and QR code all agree, standard invoices come for clearance and simplified
 * ones for reporting. It keeps no state: each token is the certificate itself
 * and its secret is derived from it.
 *
 * It does not run ZATCA's own validation rules; before going live, onboard a
 * unit in ZATCA's sandbox or simulation environment, which does.
 */

const SEED = createHash('sha256').update('baats-zatca-standin-v1').digest();
let caPem: string | null = null;
function ca(): string {
  if (caPem) return caPem;
  const e = createECDH('secp256k1'); e.setPrivateKey(SEED);
  const pub = e.getPublicKey();
  const b64u = (b: Buffer) => b.toString('base64url');
  caPem = createPrivateKey({ key: { kty: 'EC', crv: 'secp256k1', d: b64u(SEED), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: 'jwk' })
    .export({ type: 'pkcs8', format: 'pem' }) as string;
  return caPem;
}
const COMPLIANCE_CA: [string, string][] = [[der.OID.DC, 'local'], [der.OID.DC, 'baats'], [der.OID.CN, 'BAATS-Standin-Compliance-CA']];
const PRODUCTION_CA: [string, string][] = [[der.OID.DC, 'local'], [der.OID.DC, 'baats'], [der.OID.CN, 'BAATS-Standin-EInvoicing-CA']];

const secretFor = (certB64: string) => createHmac('sha256', SEED).update(certB64).digest('base64').slice(0, 44);
const tokenFor = (certB64: string) => Buffer.from(certB64).toString('base64');

/** The certificate behind a Basic token:secret header, if the secret is right. */
function authCert(header: string | undefined): string | null {
  const m = /^Basic (.+)$/.exec(header ?? '');
  if (!m) return null;
  const [token, secret] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
  if (!token || !secret) return null;
  const cert = Buffer.from(token, 'base64').toString('utf8');
  const want = Buffer.from(secretFor(cert)), got = Buffer.from(secret);
  return want.length === got.length && timingSafeEqual(want, got) ? cert : null;
}

type Answer = { status: number; body: unknown };
const err = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): Answer =>
  ({ status, body: { validationResults: { status: 'ERROR', infoMessages: [], warningMessages: [], errorMessages: [{ type: 'ERROR', code, category: 'standin', message, status: 'ERROR' }] }, ...extra } });

function checkInvoice(certB64: string, body: any, mode: 'compliance' | 'reporting' | 'clearance'): Answer {
  const xml = Buffer.from(String(body?.invoice ?? ''), 'base64').toString('utf8');
  if (!xml.includes('<Invoice')) return err(400, 'invalid-invoice', 'the invoice is not UBL XML');
  const standard = /<cbc:InvoiceTypeCode name="01/.test(xml);
  const outcome = mode === 'compliance' ? (standard ? 'clearanceStatus' : 'reportingStatus') : mode === 'clearance' ? 'clearanceStatus' : 'reportingStatus';
  const fail = outcome === 'clearanceStatus' ? 'NOT_CLEARED' : 'NOT_REPORTED';
  if (mode === 'clearance' && !standard) return err(400, 'invoice-type', 'simplified invoices are reported, not cleared', { [outcome]: fail });
  if (mode === 'reporting' && standard) return err(400, 'invoice-type', 'standard invoices are cleared, not reported', { [outcome]: fail });
  const st = checkStamp(xml);
  const problems = [...st.problems];
  if (st.cert && st.cert.base64 !== certB64 && !st.cert.publicKeyDer.equals(certInfo(certB64).publicKeyDer)) problems.push('the invoice is not signed by this unit');
  if (st.cert && !st.cert.x509.verify(caKey())) problems.push('the signing certificate was not issued by ZATCA');
  if (body?.invoiceHash !== st.hash) problems.push('invoiceHash does not match the invoice');
  const uuid = xml.match(/<cbc:UUID>([0-9a-f-]{36})<\/cbc:UUID>/)?.[1];
  if (body?.uuid !== uuid) problems.push('uuid does not match the invoice');
  if (problems.length) return { status: 400, body: { validationResults: { status: 'ERROR', infoMessages: [], warningMessages: [],
    errorMessages: problems.map((message) => ({ type: 'ERROR', code: 'standin-check', category: 'standin', message, status: 'ERROR' })) }, [outcome]: fail } };
  const ok = { validationResults: { status: 'PASS', infoMessages: [{ type: 'INFO', code: 'XSD_ZATCA_VALID', category: 'XSD validation', message: 'Complied with UBL 2.1 standards in line with ZATCA specifications', status: 'PASS' }], warningMessages: [], errorMessages: [] } };
  if (outcome === 'clearanceStatus') return { status: 200, body: { ...ok, clearanceStatus: 'CLEARED', clearedInvoice: mode === 'clearance' ? Buffer.from(xml).toString('base64') : null } };
  return { status: 200, body: { ...ok, reportingStatus: 'REPORTED' } };
}
let caPub: KeyObject | null = null;
const caKey = () => (caPub ??= createPublicKey(ca()));

/** Answer one call to the stand-in API; path is what follows the base address. */
export function handle(method: string, path: string, headers: Record<string, string | undefined>, body: any, now = new Date()): Answer {
  if (method !== 'POST') return { status: 405, body: { message: 'POST only' } };
  if (path === '/compliance') {
    if (!/^\d{6}$/.test(headers.otp ?? '')) return { status: 400, body: { errors: [{ code: 'Invalid-OTP', message: 'the one-time password from the Fatoora portal has 6 digits' }] } };
    let csr;
    try { csr = readCsr(Buffer.from(String(body?.csr ?? ''), 'base64').toString('utf8')); } catch { return { status: 400, body: { errors: [{ code: 'Invalid-CSR', message: 'the signing request cannot be read' }] } }; }
    if (!csr.valid) return { status: 400, body: { errors: [{ code: 'Invalid-CSR', message: 'the signing request signature does not check out' }] } };
    const san = Object.fromEntries(csr.san);
    if (!/^3\d{13}3$/.test(san[der.OID.UID] ?? '')) return { status: 400, body: { errors: [{ code: 'Invalid-CSR', message: 'the VAT number in the request is not a Saudi VAT number' }] } };
    if (!/^1-.+\|2-.+\|3-.+$/.test(san[der.OID.SN] ?? '')) return { status: 400, body: { errors: [{ code: 'Invalid-CSR', message: 'the serial number must read 1-maker|2-model|3-serial' }] } };
    const cert = issueCertificate(ca(), COMPLIANCE_CA, Buffer.from(String(body.csr), 'base64').toString('utf8'), { days: 30, now });
    return { status: 200, body: { requestID: Number(BigInt('0x' + certInfo(cert).x509.serialNumber) % 10n ** 13n), dispositionMessage: 'ISSUED', binarySecurityToken: tokenFor(cert), secret: secretFor(cert), errors: null } };
  }
  const cert = authCert(headers.authorization);
  if (!cert) return { status: 401, body: { message: 'unauthorised: the token and secret do not match' } };
  const issuer = certInfo(cert).issuer;
  const isCompliance = issuer.includes('Compliance');
  if (path === '/compliance/invoices') {
    if (!isCompliance) return { status: 401, body: { message: 'compliance checks take the compliance certificate' } };
    return checkInvoice(cert, body, 'compliance');
  }
  if (path === '/production/csids') {
    if (!isCompliance) return { status: 401, body: { message: 'a production certificate is requested with the compliance certificate' } };
    if (!body?.compliance_request_id) return { status: 400, body: { errors: [{ code: 'Missing-RequestID', message: 'compliance_request_id is required' }] } };
    const prod = issueFor(ca(), PRODUCTION_CA, certDetails(cert), { days: 365 * 5, now });
    return { status: 200, body: { requestID: Number(BigInt('0x' + certInfo(prod).x509.serialNumber) % 10n ** 13n), dispositionMessage: 'ISSUED', binarySecurityToken: tokenFor(prod), secret: secretFor(prod), errors: null } };
  }
  if (path === '/invoices/reporting/single' || path === '/invoices/clearance/single') {
    if (isCompliance) return { status: 401, body: { message: 'invoices are sent with the production certificate' } };
    if (path.includes('clearance') && headers['clearance-status'] !== '1') return err(400, 'clearance-off', 'Clearance-Status: 1 is required', { clearanceStatus: 'NOT_CLEARED' });
    return checkInvoice(cert, body, path.includes('clearance') ? 'clearance' : 'reporting');
  }
  return { status: 404, body: { message: 'not found' } };
}

/** A fetch that answers calls under base from the stand-in, and passes anything else on. */
export function standinFetch(base: string, next: typeof fetch = fetch): typeof fetch {
  const root = base.replace(/\/$/, '');
  return (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (!url.startsWith(root + '/')) return next(input, init);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = String(v);
    let body: unknown = null;
    try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
    const a = handle(String(init?.method ?? 'GET'), url.slice(root.length).split('?')[0], headers, body);
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
