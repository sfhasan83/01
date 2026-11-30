import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { one, type Ctx } from '../src/core/db.ts';
import { ForbiddenError } from '../src/core/errors.ts';
import * as setup from '../src/fin/setup.ts';
import * as docs from '../src/fin/documents.ts';
import * as einv from '../src/fin/einvoice.ts';
import * as zd from '../src/fin/zatca_device.ts';
import { readQr, readQrRaw } from '../src/fin/zatca.ts';
import { checkStamp, pureInvoice, stampedHash } from '../src/fin/zatca_sign.ts';
import { certInfo, newKey, readCsr } from '../src/fin/zatca_pki.ts';
import { seal } from '../src/ai/secrets.ts';
import { handle } from '../src/fin/zatca_standin.ts';
import { shape, visual } from '../src/fin/arabic.ts';
import { qrEncode } from '../src/core/qrcode.ts';
import { invoicePdf } from '../src/fin/invoicepdf.ts';
import * as hr from '../src/hr/service.ts';
import * as wps from '../src/hr/wps_gcc.ts';
import * as org from '../src/org/service.ts';
import { buildServer } from '../src/api/server.ts';
import { createTestDb, PASSWORD, seedOrg, type Seed, type TestDb } from './helpers.ts';

/**
 * Phase 6n: Gulf compliance. ZATCA phase 2 onboarding, stamping, clearance and
 * reporting (against the stand-in); wage protection files for Oman, Qatar,
 * Bahrain and Kuwait; Arabic and the QR code on the invoice PDF.
 */

let t: TestDb;
let s: Seed;
let admin: Ctx, rep1: Ctx;
let ksa: string, om: string, qa: string, kw: string;
const SECRET = randomBytes(32);
const opts: zd.ZatcaOptions = { secretKey: SECRET, allowStandin: true };

const tx = <T>(ctx: Ctx, fn: (tx: any) => Promise<T>) => t.db.withTenant(ctx, fn);
async function party(code: string, isCustomer: boolean, owner: string, ctry: string, cur: string, extra: { trn?: string; attributes?: object } = {}) {
  return tx(admin, async (q) => (await one(q, `INSERT INTO mdm.parties (tenant_id, code, name, normalized_name, is_customer, is_supplier, country_code, currency_code,
      owner_unit_id, status, tax_registration_no, attributes) VALUES (app.tenant(), $1, $1, lower($1), $2, $3, $4, $5, $6, 'active', $7, $8) RETURNING id`,
  [code, isCustomer, !isCustomer, ctry, cur, owner, extra.trn ?? null, JSON.stringify(extra.attributes ?? {})])).id as string);
}
async function invoice(companyId: string, input: Omit<docs.InvoiceInput, 'companyId'>) {
  const d = await tx(admin, (q) => docs.createInvoice(q, admin, { companyId, ...input }));
  return tx(admin, (q) => docs.postInvoice(q, admin, d.id));
}
const unit = (code: string, name: string, countryCode: string, currencyCode: string) =>
  tx(admin, async (q) => (await org.createUnit(q, admin, { typeCode: 'company', parentId: s.units.root, code, name, countryCode, currencyCode })).id as string);
const emp = (unitId: string, no: string, nationality: string) =>
  tx(admin, async (q) => (await org.createEmployee(q, admin, { employeeNo: no, firstName: no, lastName: 'Test', unitId, nationality })).id as string);

before(async () => {
  t = await createTestDb();
  s = await seedOrg(t.db);
  admin = s.adminCtx;
  rep1 = s.ctxOf(s.people.salesRep.userId);
  ksa = await unit('SA01', 'Acme KSA', 'SA', 'SAR');
  om = await unit('OM01', 'Acme Oman', 'OM', 'OMR');
  qa = await unit('QA01', 'Acme Qatar', 'QA', 'QAR');
  kw = await unit('KW01', 'Acme Kuwait', 'KW', 'KWD');
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: ksa, legalName: 'Acme Arabia LLC', taxRegistrationNo: '310000000000003', openFrom: '2026-01-01' }));
  await tx(admin, (q) => einv.updateCompanyDetails(q, admin, ksa, { street: 'King Fahd Road', buildingNo: '1234', district: 'Al Malqa', city: 'Riyadh',
    postalCode: '13521', tradeLicenceNo: '1010999999', legalNameAr: 'شركة أكمي العربية' }));
});
after(async () => { await t.drop(); });

describe('ZATCA certificates and the stand-in', () => {
  it('writes a signing request with the fields ZATCA asks for, and the stand-in issues certificates for it', async () => {
    const d = await tx(admin, (q) => zd.createDevice(q, admin, opts, ksa, { name: 'EGS-RUH-1', environment: 'standin', industry: 'Trading' }));
    const csr = readCsr(d.csr);
    assert.equal(csr.valid, true);
    assert.equal(csr.template, 'TSTZATCA-Code-Signing');
    const san = Object.fromEntries(csr.san);
    assert.equal(san['0.9.2342.19200300.100.1.1'], '310000000000003');
    assert.equal(san['2.5.4.12'], '1100');
    assert.match(san['2.5.4.4'], /^1-BAATS\|2-ERP\|3-[0-9a-f-]{36}$/);
    assert.deepEqual(csr.subject.map((x) => x[1]), ['SA', 'Riyadh', 'Acme Arabia LLC', 'EGS-RUH-1']);
    // The key stays sealed on the server; the listing never shows it.
    const listed = await tx(admin, (q) => zd.listDevices(q, admin, ksa));
    assert.equal(listed.length, 1);
    assert.equal('private_key_sealed' in listed[0], false);
    assert.match((await tx(admin, (q) => one(q, 'SELECT private_key_sealed FROM fin.zatca_devices'))).private_key_sealed, /^[A-Za-z0-9+/=]+$/);
    await assert.rejects(tx(admin, (q) => zd.createDevice(q, admin, opts, ksa, { name: 'EGS-2', environment: 'standin', industry: 'Trading' })), /already has an e-invoicing unit/);
    await assert.rejects(tx(admin, (q) => zd.createDevice(q, admin, { secretKey: SECRET }, ksa, { name: 'X', environment: 'standin', industry: 'T' })), /only for the trial/);
    await assert.rejects(tx(rep1, (q) => zd.createDevice(q, rep1, opts, ksa, { name: 'X', environment: 'sandbox', industry: 'T' })), ForbiddenError);
    // The stand-in wants a six-digit one-time password and a Saudi VAT number.
    assert.equal(handle('POST', '/compliance', { otp: '12' }, { csr: Buffer.from(d.csr).toString('base64') }).status, 400);
    assert.equal(handle('POST', '/invoices/reporting/single', { authorization: 'Basic eDp5' }, {}).status, 401);
  });
});

describe('ZATCA phase 2: onboarding, stamping, clearance and reporting', () => {
  let device: any, buyer: string, walkin: string;
  let std: any, simp: any;

  before(async () => {
    device = (await tx(admin, (q) => zd.listDevices(q, admin, ksa)))[0];
    buyer = await party('Riyadh Trading', true, ksa, 'SA', 'SAR', { trn: '300000000000003',
      attributes: { street: 'Olaya Street', building_no: '2345', district: 'Al Olaya', city: 'Riyadh', postal_code: '12611', name_ar: 'الرياض للتجارة' } });
    walkin = await party('Walk-in customer', true, ksa, 'SA', 'SAR');
  });

  it('issues without a stamp until the unit is in production', async () => {
    const pre = await invoice(ksa, { kind: 'sales_invoice', partyId: walkin, date: '2026-03-01', dueDate: '2026-03-01', lines: [{ description: 'Coffee', quantity: 1, unitPrice: 100, taxCode: 'SR' }] });
    const e = await tx(admin, (q) => einv.issue(q, admin, pre.id, opts));
    assert.deepEqual([e.counter, e.stamped, e.zatca_status], [1, false, null]);
    await assert.rejects(tx(admin, (q) => zd.submit(q, admin, opts, e.id)), /before the company was onboarded/);
  });

  it('gets the compliance certificate, passes the checks, then the production certificate', async () => {
    await assert.rejects(tx(admin, (q) => zd.runComplianceChecks(q, admin, opts, device.id)), /compliance certificate first/);
    await assert.rejects(tx(admin, (q) => zd.requestCompliance(q, admin, opts, device.id, '12a456')), /6 digits/);
    const c = await tx(admin, (q) => zd.requestCompliance(q, admin, opts, device.id, '123345'));
    assert.equal(c.status, 'compliance');
    await assert.rejects(tx(admin, (q) => zd.requestProduction(q, admin, opts, device.id)), /checks must all pass/);
    const k = await tx(admin, (q) => zd.runComplianceChecks(q, admin, opts, device.id));
    assert.equal(k.status, 'checked');
    assert.deepEqual(k.checks.map((x: any) => [x.label, x.passed, x.status]), [
      ['standard invoice', true, 'CLEARED'], ['standard credit note', true, 'CLEARED'], ['simplified invoice', true, 'REPORTED'], ['simplified credit note', true, 'REPORTED']]);
    // A production certificate for another key (as ZATCA's developer portal always returns) leaves the unit at "checked".
    const realKey = (await tx(admin, (q) => one(q, 'SELECT private_key_sealed FROM fin.zatca_devices WHERE id = $1', [device.id]))).private_key_sealed;
    await tx(admin, (q) => q.query('UPDATE fin.zatca_devices SET private_key_sealed = $2 WHERE id = $1', [device.id, seal(SECRET, newKey().privatePem)]));
    await assert.rejects(tx(admin, (q) => zd.requestProduction(q, admin, opts, device.id)), /different key/);
    await tx(admin, (q) => q.query('UPDATE fin.zatca_devices SET private_key_sealed = $2 WHERE id = $1', [device.id, realKey]));
    const p = await tx(admin, (q) => zd.requestProduction(q, admin, opts, device.id));
    assert.equal(p.status, 'active');
    assert.ok(new Date(p.certificate_expires) > new Date(Date.now() + 365 * 86_400_000));
  });

  it('stamps each new e-invoice: XAdES signature, nine QR fields, and the chain carries on', async () => {
    std = await invoice(ksa, { kind: 'sales_invoice', partyId: buyer, date: '2026-03-02', dueDate: '2026-04-01', lines: [{ description: 'Consulting', quantity: 2, unitPrice: 1000, taxCode: 'SR' }] });
    simp = await invoice(ksa, { kind: 'sales_invoice', partyId: walkin, date: '2026-03-02', dueDate: '2026-03-02', lines: [{ description: "Tea & cake 'special'", quantity: 1, unitPrice: 40, taxCode: 'SR' }] });
    const e1 = await tx(admin, (q) => einv.issue(q, admin, std.id, opts));
    const e2 = await tx(admin, (q) => einv.issue(q, admin, simp.id, opts));
    assert.deepEqual([e1.counter, e1.stamped, e1.submission, e1.zatca_status], [2, true, 'clearance', 'pending']);
    assert.deepEqual([e2.counter, e2.submission], [3, 'reporting']);
    assert.equal(e2.previous_hash, e1.invoice_hash);
    const x2 = (await tx(admin, (q) => einv.getEinvoice(q, admin, e2.id))).xml as string;
    // Written as canonical XML: quotes and apostrophes in text stay as they are.
    assert.match(x2, /<cbc:Name>Tea &amp; cake 'special'<\/cbc:Name>/);
    assert.match(x2, /<ext:UBLExtensions>[\s\S]*<ds:SignatureValue>[^<]+<\/ds:SignatureValue>/);
    assert.match(x2, /<cac:Signature>\n\s*<cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice<\/cbc:ID>/);
    assert.equal(stampedHash(x2), e2.invoice_hash);
    assert.ok(!pureInvoice(x2).includes('UBLExtensions') && !pureInvoice(x2).includes('<cbc:ID>QR</cbc:ID>') && !pureInvoice(x2).startsWith('<?xml'));
    assert.deepEqual(checkStamp(x2).problems, []);
    const qr = readQrRaw(e2.qr);
    assert.equal(qr.length, 9);
    assert.equal(qr[5].toString(), e2.invoice_hash);
    const cert = certInfo(x2.match(/<ds:X509Certificate>([^<]+)</)![1]);
    assert.ok(qr[7].equals(cert.publicKeyDer));
    assert.ok(qr[8].equals(cert.signature));
    assert.match(cert.issuer, /BAATS-Standin-EInvoicing-CA/);
    // Any change to the stamped XML shows.
    assert.ok(checkStamp(x2.replace('Tea &amp; cake', 'Tea &amp; cakes')).problems.length >= 2);
    const chain = await tx(admin, (q) => einv.checkChain(q, admin, ksa));
    assert.deepEqual([chain.invoices, chain.intact], [3, true]);
  });

  it('clears the standard invoice and reports the simplified one', async () => {
    const e1 = await tx(admin, (q) => one(q, 'SELECT id FROM fin.einvoices WHERE invoice_id = $1', [std.id]));
    const c = await tx(admin, (q) => zd.submit(q, admin, opts, e1.id));
    assert.deepEqual([c.zatca_status, c.has_cleared_xml, c.attempts], ['cleared', true, 1]);
    await assert.rejects(tx(admin, (q) => zd.submit(q, admin, opts, e1.id)), /already cleared/);
    const cleared = await tx(admin, (q) => zd.clearedXml(q, admin, e1.id));
    assert.match(cleared, /<ext:UBLExtensions>/);
    const r = await tx(admin, (q) => zd.submitPending(q, admin, opts, ksa));
    assert.deepEqual(r, { sent: 1, cleared: 0, reported: 1, rejected: 0, pending: 0 });
    const list = await tx(admin, (q) => einv.listEinvoices(q, admin, ksa));
    assert.deepEqual(list.filter((x: any) => x.einvoice_id).map((x: any) => x.status).sort(), ['accepted', 'accepted', 'generated']);
    // What ZATCA said is kept; a cleared invoice cannot be changed.
    await assert.rejects(tx(admin, (q) => q.query(`UPDATE fin.einvoices SET cleared_xml = 'x' WHERE id = $1`, [e1.id])), /cannot change/);
  });

  it('refuses an invoice whose hash, signature or type does not check out, with the reasons', async () => {
    const e = await tx(admin, (q) => one(q, 'SELECT e.* FROM fin.einvoices e WHERE invoice_id = $1', [simp.id]));
    const d = await tx(admin, (q) => one(q, 'SELECT production_certificate, production_secret_sealed FROM fin.zatca_devices WHERE status = $1', ['active']));
    const { open } = await import('../src/ai/secrets.ts');
    const auth = 'Basic ' + Buffer.from(`${Buffer.from(d.production_certificate).toString('base64')}:${open(SECRET, d.production_secret_sealed)}`).toString('base64');
    const send = (path: string, b: object, extra: Record<string, string> = {}) => handle('POST', path, { authorization: auth, ...extra }, b);
    const good = { invoiceHash: e.invoice_hash, uuid: e.uuid, invoice: Buffer.from(e.xml).toString('base64') };
    assert.equal(send('/invoices/reporting/single', good).status, 200);
    const wrongHash: any = send('/invoices/reporting/single', { ...good, invoiceHash: Buffer.alloc(32).toString('base64') });
    assert.equal(wrongHash.status, 400);
    assert.equal(wrongHash.body.reportingStatus, 'NOT_REPORTED');
    assert.match(zd.reasons(wrongHash.body), /invoiceHash does not match/);
    const tampered: any = send('/invoices/reporting/single', { ...good, invoice: Buffer.from(e.xml.replace('Tea', 'Tee')).toString('base64') });
    assert.match(zd.reasons(tampered.body), /signature does not verify/);
    assert.match(zd.reasons((send('/invoices/clearance/single', good, { 'clearance-status': '1' }) as any).body), /reported, not cleared/);
  });

  it('prints the ZATCA QR code and the Arabic title and names on the PDF', async () => {
    const { pdf } = await tx(admin, (q) => invoicePdf(q, admin, std.id));
    const text = pdf.toString('latin1');
    assert.match(text, /\/Subtype \/Type0 \/BaseFont \/NotoSansArabic-Bold \/Encoding \/Identity-H/);
    assert.match(text, /\/FontFile2 \d+ 0 R/);
    // The ToUnicode map lets the Arabic be copied out as presentation forms of what was typed.
    const streams = [...text.matchAll(/stream\n([\s\S]*?)\nendstream/g)].map((m) => m[1]);
    const tounicode = streams.find((x) => x.includes('beginbfchar'))!;
    assert.ok(tounicode.includes(Buffer.from(shape('فاتورة').at(-1)!, 'utf16le').swap16().toString('hex')));
    // The page draws the QR code (many small squares) and the embedded font is the real file.
    const page = streams.find((x) => x.includes(' re ') && x.includes('/F3') || x.includes('/F4'))!;
    assert.ok((page.match(/ re /g) ?? []).length > 300);
    const font = streams.find((x) => x.length > 30000)!;
    assert.equal(inflateSync(Buffer.from(font, 'latin1')).readUInt32BE(0), 0x00010000);
  });
});

describe('Arabic shaping and layout, and QR codes', () => {
  it('joins letters into their forms with lam-alef ligatures, and lays a line out right to left', () => {
    // beh (initial) + yeh (medial) + teh (final) = بيت
    assert.deepEqual([...shape('بيت')].map((c) => c.codePointAt(0)!.toString(16)), ['fe91', 'fef4', 'fe96']);
    // lam + alef = one ligature; the dal does not join forward.
    assert.deepEqual([...shape('لا')].map((c) => c.codePointAt(0)!.toString(16)), ['fefb']);
    assert.deepEqual([...shape('دب')].map((c) => c.codePointAt(0)!.toString(16)), ['fea9', 'fe8f']);
    // Short vowels are left out of the printed text.
    assert.equal(shape('بَ'), shape('ب'));
    // An Arabic line with a number: letters right to left, the number left to right.
    const v = visual('فاتورة 123');
    assert.ok(v.startsWith('123 '));
    assert.equal([...v].at(-1), shape('فاتورة')[0]);
    // A Latin line with an Arabic word keeps the Latin order.
    assert.ok(visual('Invoice لا').startsWith('Invoice '));
  });

  it('makes QR codes of the right size for the text', () => {
    assert.equal(qrEncode('hello').length, 21);
    assert.equal(qrEncode('x'.repeat(120)).length, 45);
    // A stamped ZATCA QR (about 400 characters) fits a version-15-ish code.
    assert.ok(qrEncode('A'.repeat(400)).length <= 81);
  });
});

describe('wage protection files outside the UAE', () => {
  before(async () => {
    await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: om, legalName: 'Acme Oman LLC', openFrom: '2026-01-01' }));
    await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: qa, legalName: 'Acme Qatar WLL', openFrom: '2026-01-01' }));
    await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: kw, legalName: 'Acme Kuwait WLL', openFrom: '2026-01-01' }));
  });

  it('writes the Central Bank of Oman WPS file', async () => {
    const omani = await emp(om, 'O001', 'OM'), expat = await emp(om, 'O002', 'IN');
    const k1 = await tx(admin, (q) => hr.createContract(q, admin, { employeeId: omani, companyId: om, startDate: '2025-01-01', basic: 800, housing: 200 }));
    const k2 = await tx(admin, (q) => hr.createContract(q, admin, { employeeId: expat, companyId: om, startDate: '2025-01-01', basic: 500 }));
    let run = await tx(admin, (q) => hr.runPayroll(q, admin, { companyId: om, period: '2026-03' }));
    run = await tx(admin, (q) => hr.postPayroll(q, admin, run.id));
    const pay = { date: '2026-04-01', employerId: '1234567', employerBankCode: 'BMUSOMRX', payerAccount: '0123456789012' };
    await assert.rejects(tx(admin, (q) => hr.payPayroll(q, admin, run.id, { date: '2026-04-01' })), /commercial registration/);
    await assert.rejects(tx(admin, (q) => hr.payPayroll(q, admin, run.id, pay)), /missing for O001, O002/);
    await assert.rejects(tx(admin, (q) => wps.setWpsDetails(q, admin, k1.id, { idType: 'qid', idNumber: '12345678901' })), /civil_id or passport/);
    await assert.rejects(tx(admin, (q) => wps.setWpsDetails(q, admin, k1.id, { idType: 'civil_id', idNumber: '12' })), /8 to 12 digits/);
    await tx(admin, (q) => wps.setWpsDetails(q, admin, k1.id, { idType: 'civil_id', idNumber: '12345678', bankCode: 'BMUSOMRX', iban: 'OM810180000001299123456' }));
    await tx(admin, (q) => wps.setWpsDetails(q, admin, k2.id, { idType: 'passport', idNumber: 'N1234567', bankCode: 'NBOMOMRX', iban: 'OM020270000004321098765' }));
    const paid = await tx(admin, (q) => hr.payPayroll(q, admin, run.id, pay));
    const lines = paid.content!.trim().split('\r\n');
    assert.match(paid.fileName!, /^WPS_1234567_202603_\d{12}\.csv$/);
    assert.equal(lines[0], 'Employer CR-NO,Payer CR-NO,Payer Bank Short Name,Payer Account Number,Salary Year,Salary Month,Total Salaries,Number Of Records,Payment Type');
    const head = lines[1].split(',');
    assert.deepEqual(head.slice(0, 6), ['1234567', '1234567', 'BMUSOMRX', '0123456789012', '2026', '03']);
    assert.equal(Number(head[6]), paid.total);
    assert.equal(head[7], '2');
    const o1 = lines[3].split(','), o2 = lines[4].split(',');
    assert.deepEqual(o1.slice(0, 7), ['C', '12345678', 'O001', 'O001 Test', 'BMUSOMRX', 'OM810180000001299123456', 'M']);
    assert.equal(o2[0], 'P');
    // The Omani's Social Protection Fund share is shown, in baisa (three decimals).
    assert.match(o1[13], /^\d+\.\d{3}$/);
    assert.ok(Number(o1[13]) > 0);
    assert.equal(Number(o2[13]), 0);
    const again = await tx(admin, (q) => wps.paymentFile(q, admin, run.id));
    assert.equal(again.content, paid.content);
  });

  it('writes the Qatar salary information file (SIF) and checks the QID', async () => {
    const e = await emp(qa, 'Q001', 'PH');
    const k = await tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: qa, startDate: '2025-01-01', basic: 4000, housing: 1500 }));
    await assert.rejects(tx(admin, (q) => wps.setWpsDetails(q, admin, k.id, { idType: 'qid', idNumber: '123' })), /11 digits/);
    await tx(admin, (q) => wps.setWpsDetails(q, admin, k.id, { idType: 'qid', idNumber: '28460800123', visaId: 'V123', bankCode: 'QNBA', iban: 'QA58DOHB00001234567890ABCDEFG' }));
    let run = await tx(admin, (q) => hr.runPayroll(q, admin, { companyId: qa, period: '2026-03' }));
    run = await tx(admin, (q) => hr.postPayroll(q, admin, run.id));
    await assert.rejects(tx(admin, (q) => hr.payPayroll(q, admin, run.id, { date: '2026-04-01', employerId: '123', employerBankCode: 'QNBA', payerAccount: 'QA00' })), /Qatar IBAN/);
    const paid = await tx(admin, (q) => hr.payPayroll(q, admin, run.id, { date: '2026-04-01', employerId: '5512345', employerBankCode: 'QNBA', payerAccount: 'QA58DOHB00001234567890ABCDEFG' }));
    assert.match(paid.fileName!, /^SIF_5512345_QNBA_\d{8}_\d{4}\.csv$/);
    const lines = paid.content!.trim().split('\r\n');
    assert.equal(lines[1].split(',')[7], '202603');
    assert.equal(lines[1].split(',')[10], '1');
    const r = lines[3].split(',');
    assert.deepEqual(r.slice(0, 7), ['1', '28460800123', 'V123', 'Q001 Test', 'QNBA', 'QA58DOHB00001234567890ABCDEFG', 'M']);
    assert.deepEqual([r[8], r[9], r[11]], ['5500.00', '4000.00', '1500.00']);
  });

  it('writes the Kuwait salary transfer file, with a note to check the bank layout', async () => {
    const e = await emp(kw, 'K001', 'EG');
    const k = await tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: kw, startDate: '2024-01-01', basic: 500.5 }));
    await tx(admin, (q) => wps.setWpsDetails(q, admin, k.id, { idType: 'civil_id', idNumber: '287010112345', bankCode: 'NBOKKWKW', iban: 'KW81CBKU0000000000001234560101' }));
    let run = await tx(admin, (q) => hr.runPayroll(q, admin, { companyId: kw, period: '2026-03' }));
    run = await tx(admin, (q) => hr.postPayroll(q, admin, run.id));
    const paid = await tx(admin, (q) => hr.payPayroll(q, admin, run.id, { date: '2026-04-01' }));
    assert.match(paid.note ?? '', /bank's template/);
    const r = paid.content!.trim().split('\r\n')[3].split(',');
    assert.deepEqual(r.slice(0, 7), ['1', '287010112345', 'K001', 'K001 Test', 'NBOKKWKW', 'KW81CBKU0000000000001234560101', '500.500']);
    await assert.rejects(tx(admin, (q) => wps.setWpsDetails(q, admin, k.id, { iban: 'KW00' })), /Kuwait IBAN/);
  });
});

describe('API', () => {
  it('onboards a unit and reaches the files over HTTP, with the stand-in only when switched on', async () => {
    const off = buildServer({ db: t.db, platformAdminKey: 'k', ai: { secretKey: SECRET.toString('base64') } });
    const on = buildServer({ db: t.db, platformAdminKey: 'k', ai: { secretKey: SECRET.toString('base64') }, connectors: { zatcaStandin: true } });
    const login = await on.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant: s.code, email: `admin@${s.code}.test`, password: PASSWORD } });
    const h = { authorization: `Bearer ${login.json().token}` };
    const devs = await on.inject({ method: 'GET', url: `/v1/fin/companies/${ksa}/zatca/devices`, headers: h });
    assert.equal(devs.statusCode, 200);
    const id = devs.json()[0].id;
    const r1 = await on.inject({ method: 'POST', url: `/v1/fin/zatca/devices/${id}/retire`, headers: h });
    assert.equal(r1.json().status, 'retired');
    const bad = await off.inject({ method: 'POST', url: `/v1/fin/companies/${ksa}/zatca/devices`, headers: h, payload: { name: 'EGS-2', environment: 'standin', industry: 'Trading' } });
    assert.equal(bad.statusCode, 422);
    const ok = await on.inject({ method: 'POST', url: `/v1/fin/companies/${ksa}/zatca/devices`, headers: h, payload: { name: 'EGS-2', environment: 'standin', industry: 'Trading' } });
    assert.equal(ok.statusCode, 201);
    const otp = await on.inject({ method: 'POST', url: `/v1/fin/zatca/devices/${ok.json().id}/compliance`, headers: h, payload: { otp: '123345' } });
    assert.equal(otp.json().status, 'compliance');
    const run = (await tx(admin, (q) => one(q, `SELECT id FROM hr.payroll_runs WHERE company_id = $1`, [om]))).id;
    const f = await on.inject({ method: 'GET', url: `/v1/hr/payroll/${run}/payment-file`, headers: h });
    assert.match(f.headers['content-type'] as string, /text\/csv/);
    assert.match(f.body, /^Employer CR-NO/);
    await off.close(); await on.close();
  });
});
