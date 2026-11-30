import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createVerify, randomBytes } from 'node:crypto';
import { one, type Ctx } from '../src/core/db.ts';
import * as setup from '../src/fin/setup.ts';
import * as docs from '../src/fin/documents.ts';
import * as tax from '../src/fin/tax.ts';
import * as einv from '../src/fin/einvoice.ts';
import * as filing from '../src/fin/filing.ts';
import { filingStandinFetch, HMRC_STANDIN, irpStandinPublicKey } from '../src/fin/filing_standin.ts';
import { invoicePdf } from '../src/fin/invoicepdf.ts';
import * as mdm from '../src/mdm/service.ts';
import * as org from '../src/org/service.ts';
import { buildServer } from '../src/api/server.ts';
import { createTestDb, PASSWORD, seedOrg, type Seed, type TestDb } from './helpers.ts';

/**
 * Phase 6o: filing with tax authorities, against the stand-ins. HMRC Making Tax
 * Digital for VAT (sign-in, obligations, the return with its receipt and the
 * posting, liabilities, fraud prevention headers); FBR digital invoicing and
 * IRP e-invoice registration with the authorities' QR codes.
 */

let t: TestDb;
let s: Seed;
let admin: Ctx;
let uk: string, uk2: string, ind: string, pak: string;
let item: string;
const SECRET = randomBytes(32);
const opts: filing.FilingOptions = { secretKey: SECRET, allowStandin: true, vendorVersion: '0.25.0' };
const browser: filing.ClientInfo = { ip: '127.0.0.1', port: 51000, deviceId: 'beec798b-b366-47fa-b1f8-92cede14a1ce', timezone: 'UTC+04:00',
  screens: 'width=1920&height=1080&scaling-factor=1&colour-depth=24', windowSize: 'width=1256&height=803' };

const tx = <T>(ctx: Ctx, fn: (tx: any) => Promise<T>) => t.db.withTenant(ctx, fn);
async function party(code: string, isCustomer: boolean, owner: string, ctry: string, cur: string, taxNo: string | null = null, attributes: object = {}) {
  return tx(admin, async (q) => (await one(q, `INSERT INTO mdm.parties (tenant_id, code, name, normalized_name, is_customer, is_supplier, country_code, currency_code,
      owner_unit_id, status, tax_registration_no, attributes) VALUES (app.tenant(), $1, $1, lower($1), $2, $3, $4, $5, $6, 'active', $7, $8) RETURNING id`,
  [code, isCustomer, !isCustomer, ctry, cur, owner, taxNo, JSON.stringify(attributes)])).id as string);
}
async function invoice(companyId: string, input: Omit<docs.InvoiceInput, 'companyId'>) {
  const d = await tx(admin, (q) => docs.createInvoice(q, admin, { companyId, ...input }));
  return tx(admin, (q) => docs.postInvoice(q, admin, d.id));
}
const line = (amount: number, taxCode: string, extra: object = {}) => ({ description: `Line ${taxCode}`, quantity: 1, unitPrice: amount, taxCode, ...extra });
const unit = (code: string, name: string, countryCode: string, currencyCode: string) =>
  tx(admin, async (q) => (await org.createUnit(q, admin, { typeCode: 'company', parentId: s.units.root, code, name, countryCode, currencyCode })).id as string);

// The last full calendar quarter, which the HMRC stand-in has an open obligation for.
const today = new Date();
const qIdx = Math.floor(today.getUTCMonth() / 3) - 1;
const qYear = qIdx < 0 ? today.getUTCFullYear() - 1 : today.getUTCFullYear(), qNo = (qIdx + 4) % 4;
const Q_START = `${qYear}-${String(qNo * 3 + 1).padStart(2, '0')}-01`;
const Q_END = new Date(Date.UTC(qYear, qNo * 3 + 3, 0)).toISOString().slice(0, 10);
const Q_KEY = `${String(qYear).slice(2)}A${qNo + 1}`;
const inQ = (day: number) => `${Q_START.slice(0, 8)}${String(day).padStart(2, '0')}`;

const MAHARASHTRA = '27AAPFU0939F1ZV', KARNATAKA = '29AABCU9603R1ZJ';

before(async () => {
  t = await createTestDb();
  s = await seedOrg(t.db);
  admin = s.adminCtx;
  uk = await unit('MTD1', 'Acme UK', 'GB', 'GBP');
  uk2 = await unit('MTD2', 'Acme UK Two', 'GB', 'GBP');
  ind = await unit('IRP1', 'Acme India', 'IN', 'INR');
  pak = await unit('FBR1', 'Acme Pakistan', 'PK', 'PKR');
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: uk, legalName: 'Acme UK Ltd', taxRegistrationNo: 'GB123456789', openFrom: `${qYear}-01-01` }));
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: uk2, legalName: 'Acme UK Two Ltd', taxRegistrationNo: 'GB987654321', openFrom: `${qYear}-01-01` }));
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: ind, legalName: 'Acme India Pvt Ltd', taxRegistrationNo: MAHARASHTRA, openFrom: '2026-04-01' }));
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: pak, legalName: 'Acme Pakistan (Pvt) Ltd', taxRegistrationNo: '1234567-8', openFrom: '2026-07-01' }));
  await tx(admin, (q) => einv.updateCompanyDetails(q, admin, ind, { street: '5 Nariman Point', city: 'Mumbai', postalCode: '400021' }));
  await tx(admin, (q) => einv.updateCompanyDetails(q, admin, pak, { province: 'Sindh', street: 'I.I. Chundrigar Road', city: 'Karachi' }));
  await tx(admin, (q) => mdm.createUom(q, admin, { code: 'PCS', name: 'Pieces' }));
  item = (await tx(admin, (q) => mdm.createItem(q, admin, { code: 'LAPTOP', name: 'Laptop', itemType: 'non_stock', baseUom: 'PCS', attributes: { hsn: '84713010', hs_code: '8471.3010' } }))).id;
  for (const co of [uk, uk2]) {
    const cust = await party(`London Retail ${co.slice(0, 4)}`, true, co, 'GB', 'GBP');
    const sup = await party(`Leeds Supplies ${co.slice(0, 4)}`, false, co, 'GB', 'GBP');
    await invoice(co, { kind: 'sales_invoice', partyId: cust, date: inQ(10), dueDate: inQ(28), lines: [line(1000, 'SR'), line(100, 'RR')] });
    await invoice(co, { kind: 'purchase_invoice', partyId: sup, date: inQ(12), lines: [line(500, 'SR', { account: '5500' })] });
  }
});
after(async () => { await t.drop(); });

/** Sign a connection in to the HMRC stand-in, as the console does. */
async function signIn(id: string, o = opts) {
  const a = await tx(admin, (q) => filing.authorizeHmrc(q, admin, o, id, 'http://localhost:3000/console/'));
  return tx(admin, (q) => filing.finishHmrc(q, admin, o, id, { code: a.code!, state: a.state, redirectUri: 'http://localhost:3000/console/' }));
}

describe('HMRC Making Tax Digital for VAT', () => {
  let conn: any;

  it('connects only UK companies, checks the VAT number and keeps the stand-in to trials', async () => {
    await assert.rejects(tx(admin, (q) => filing.createConnection(q, admin, opts, ind, { authority: 'hmrc', environment: 'standin', identifier: '123456789' })), /companies in the UK/);
    await assert.rejects(tx(admin, (q) => filing.createConnection(q, admin, opts, uk, { authority: 'hmrc', environment: 'standin', identifier: '12345' })), /9 digits/);
    await assert.rejects(tx(admin, (q) => filing.createConnection(q, admin, { ...opts, allowStandin: false }, uk, { authority: 'hmrc', environment: 'standin', identifier: '123456789' })), /trial/);
    await assert.rejects(tx(admin, (q) => filing.createConnection(q, admin, opts, uk, { authority: 'hmrc', environment: 'sandbox', identifier: '123456789' })), /client ID and secret/);
  });

  it('sends the user to HMRC\'s own sign-in page for the sandbox', async () => {
    const c = await tx(admin, (q) => filing.createConnection(q, admin, opts, uk, { authority: 'hmrc', environment: 'sandbox', identifier: 'GB 123 4567 89', clientId: 'my-app', clientSecret: 'shh' }));
    assert.equal(c.identifier, '123456789');
    assert.equal(c.status, 'new');
    assert.equal(c.secret_sealed, undefined);
    const a = await tx(admin, (q) => filing.authorizeHmrc(q, admin, opts, c.id, 'https://erp.example.com/console/'));
    const u = new URL(a.url);
    assert.equal(u.origin + u.pathname, 'https://test-www.tax.service.gov.uk/oauth/authorize');
    assert.deepEqual([u.searchParams.get('client_id'), u.searchParams.get('scope'), u.searchParams.get('response_type'), u.searchParams.get('state')], ['my-app', 'read:vat write:vat', 'code', a.state]);
    assert.equal(a.code, null);
    await assert.rejects(tx(admin, (q) => filing.createConnection(q, admin, opts, uk, { authority: 'hmrc', environment: 'standin', identifier: '123456789' })), /already connected/);
    await tx(admin, (q) => filing.retireConnection(q, admin, c.id));
  });

  it('signs in to the stand-in and refuses a sign-in it did not start', async () => {
    conn = await tx(admin, (q) => filing.createConnection(q, admin, opts, uk, { authority: 'hmrc', environment: 'standin', identifier: '123456789' }));
    const a = await tx(admin, (q) => filing.authorizeHmrc(q, admin, opts, conn.id, 'http://localhost:3000/console/'));
    assert.ok(a.code);
    await assert.rejects(tx(admin, (q) => filing.finishHmrc(q, admin, opts, conn.id, { code: a.code!, state: 'forged', redirectUri: 'http://localhost:3000/console/' })), /not started here/);
    const c = await tx(admin, (q) => filing.finishHmrc(q, admin, opts, conn.id, { code: a.code!, state: a.state, redirectUri: 'http://localhost:3000/console/' }));
    assert.equal(c.status, 'connected');
    const row = await tx(admin, (q) => one(q, 'SELECT access_sealed, oauth_state FROM fin.tax_connections WHERE id = $1', [conn.id]));
    assert.ok(row.access_sealed && !row.access_sealed.includes('access.'));
    assert.equal(row.oauth_state, null);
  });

  it('lists the open obligations and previews the nine boxes for one', async () => {
    const obs = await tx(admin, (q) => filing.hmrcObligations(q, admin, opts, uk, browser, { status: 'O' }));
    const ob = obs.find((o: any) => o.periodKey === Q_KEY);
    assert.ok(ob, `no obligation ${Q_KEY}`);
    assert.deepEqual([ob.start, ob.end, ob.status, ob.vatReturn], [Q_START, Q_END, 'O', null]);
    const p = await tx(admin, (q) => filing.hmrcPreview(q, admin, opts, uk, browser, Q_KEY));
    assert.deepEqual([p.body.vatDueSales, p.body.totalVatDue, p.body.vatReclaimedCurrPeriod, p.body.netVatDue, p.body.totalValueSalesExVAT, p.body.totalValuePurchasesExVAT, p.body.finalised],
      [205, 205, 100, 105, 1100, 500, true]);
    assert.match(p.declaration, /legal declaration/);
    await assert.rejects(tx(admin, (q) => filing.hmrcPreview(q, admin, opts, uk, browser, '99Z9')), /no open VAT obligation/);
  });

  it('files the return: posted in BAATS, sent to HMRC, receipt kept, and only once', async () => {
    await assert.rejects(tx(admin, (q) => filing.hmrcSubmit(q, admin, opts, uk, browser, { periodKey: Q_KEY, declaration: false })), /declare/);
    const r = await tx(admin, (q) => filing.hmrcSubmit(q, admin, opts, uk, browser, { periodKey: Q_KEY, declaration: true }));
    assert.equal(r.status, 'accepted');
    assert.match(String(r.receipt!.formBundleNumber), /^\d{12}$/);
    assert.equal(r.receipt!.paymentIndicator, 'BANK');
    assert.ok(r.receipt!.chargeRefNumber);
    assert.equal(r.vatReturn!.period_key, Q_KEY);
    assert.equal(r.vatReturn!.filed_ref, `HMRC ${r.receipt!.formBundleNumber}`);
    assert.equal(Number(r.vatReturn!.net_payable), 105);
    const j = await tx(admin, (q) => one(q, `SELECT j.type FROM fin.vat_returns v JOIN fin.journals j ON j.id = v.journal_id WHERE v.id = $1`, [r.vatReturn!.id]));
    assert.equal(j.type, 'vat_return');
    const subs = await tx(admin, (q) => filing.listSubmissions(q, admin, uk));
    assert.deepEqual([subs[0].status, subs[0].kind, subs[0].reference, subs[0].receipt], ['accepted', 'vat_return', Q_KEY, String(r.receipt!.formBundleNumber)]);
    // HMRC now shows the period as fulfilled, with the BAATS return beside it.
    const obs = await tx(admin, (q) => filing.hmrcObligations(q, admin, opts, uk, browser, { from: Q_START, to: Q_END }));
    assert.deepEqual([obs[0].status, obs[0].vatReturn.submitted], ['F', true]);
    await assert.rejects(tx(admin, (q) => filing.hmrcSubmit(q, admin, opts, uk, browser, { periodKey: Q_KEY, declaration: true })), /no open VAT obligation/);
    const back = await tx(admin, (q) => filing.hmrcViewReturn(q, admin, opts, uk, browser, Q_KEY));
    assert.equal(back.netVatDue, 105);
    const acct = await tx(admin, (q) => filing.hmrcAccount(q, admin, opts, uk, browser, Q_START, Q_END));
    assert.deepEqual(acct.liabilities.map((l: any) => [l.type, l.outstandingAmount]), [['VAT Return Debit Charge', 105]]);
    assert.deepEqual(acct.payments, []);
    // What was sent cannot be changed.
    await assert.rejects(tx(admin, (q) => q.query(`UPDATE fin.tax_submissions SET receipt = 'x'`)), /kept as sent|permission denied/);
  });

  it('uses a return already posted in BAATS for the period', async () => {
    await signInConnection(uk2);
    const posted = await tx(admin, (q) => tax.fileVatReturn(q, admin, uk2, Q_START, Q_END, 'paper copy'));
    const r = await tx(admin, (q) => filing.hmrcSubmit(q, admin, opts, uk2, browser, { periodKey: Q_KEY, declaration: true }));
    assert.equal(r.status, 'accepted');
    assert.equal(r.vatReturn!.id, posted.id);
    assert.equal(r.vatReturn!.filed_ref, 'paper copy');
    const n = await tx(admin, (q) => one(q, `SELECT count(*)::int AS n FROM fin.vat_returns WHERE company_id = $1`, [uk2]));
    assert.equal(n.n, 1);
  });

  it('undoes the posting when HMRC turns the return down, and keeps the refusal', async () => {
    // Retire and reconnect against the sandbox address, with HMRC answering through a fetch that refuses returns.
    const refusing: typeof fetch = async (input: any, init?: RequestInit) => {
      const url = String(typeof input === 'string' ? input : input.url).replace('https://test-api.service.hmrc.gov.uk', HMRC_STANDIN);
      if (init?.method === 'POST' && url.endsWith('/returns')) {
        return new Response(JSON.stringify({ code: 'INVALID_REQUEST', message: 'Invalid request', errors: [{ code: 'INVALID_MONETARY_AMOUNT', message: 'amount is wrong', path: '/vatDueSales' }] }),
          { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return filingStandinFetch(fetch)(url, init);
    };
    const o = { ...opts, fetchImpl: refusing };
    const co = await unit('MTD3', 'Acme UK Three', 'GB', 'GBP');
    await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: co, legalName: 'Acme UK Three Ltd', taxRegistrationNo: 'GB555555555', openFrom: `${qYear}-01-01` }));
    const cust = await party('Bath Retail', true, co, 'GB', 'GBP');
    await invoice(co, { kind: 'sales_invoice', partyId: cust, date: inQ(5), dueDate: inQ(25), lines: [line(200, 'SR')] });
    const c = await tx(admin, (q) => filing.createConnection(q, admin, o, co, { authority: 'hmrc', environment: 'sandbox', identifier: '555555555', clientId: 'my-app', clientSecret: 'shh' }));
    const a = await tx(admin, (q) => filing.authorizeHmrc(q, admin, o, c.id, 'http://localhost:3000/console/'));
    // The user signs in on HMRC's page; here the stand-in's page stands in for it.
    const page = await filingStandinFetch(fetch)(a.url.replace('https://test-www.tax.service.gov.uk', HMRC_STANDIN), { redirect: 'manual' });
    const code = new URL(page.headers.get('location')!).searchParams.get('code')!;
    await tx(admin, (q) => filing.finishHmrc(q, admin, o, c.id, { code, state: a.state, redirectUri: 'http://localhost:3000/console/' }));
    const r = await tx(admin, (q) => filing.hmrcSubmit(q, admin, o, co, browser, { periodKey: Q_KEY, declaration: true }));
    assert.equal(r.status, 'rejected');
    assert.match(r.message!, /INVALID_MONETARY_AMOUNT: amount is wrong/);
    const left = await tx(admin, (q) => one(q, `SELECT (SELECT count(*)::int FROM fin.vat_returns WHERE company_id = $1) AS returns,
      (SELECT count(*)::int FROM fin.journals WHERE company_id = $1 AND type = 'vat_return') AS journals,
      (SELECT count(*)::int FROM fin.tax_submissions WHERE company_id = $1 AND status = 'rejected') AS refused`, [co]));
    assert.deepEqual(left, { returns: 0, journals: 0, refused: 1 });
  });

  it('refreshes an expired HMRC sign-in by itself', async () => {
    await tx(admin, (q) => q.query(`UPDATE fin.tax_connections SET access_expires = now() - interval '1 minute' WHERE id = $1`, [conn.id]));
    const obs = await tx(admin, (q) => filing.hmrcObligations(q, admin, opts, uk, browser, { status: 'O' }));
    assert.ok(obs.length > 0);
    const row = await tx(admin, (q) => one(q, 'SELECT access_expires > now() AS fresh FROM fin.tax_connections WHERE id = $1', [conn.id]));
    assert.equal(row.fresh, true);
  });

  it('sends the fraud prevention headers for a desktop install and for a web app', async () => {
    const d = filing.fraudHeaders(admin, opts, browser);
    assert.equal(d['Gov-Client-Connection-Method'], 'DESKTOP_APP_DIRECT');
    assert.equal(d['Gov-Client-Device-ID'], browser.deviceId);
    assert.equal(d['Gov-Client-Timezone'], 'UTC+04:00');
    assert.equal(d['Gov-Client-Screens'], browser.screens);
    assert.equal(d['Gov-Vendor-Version'], 'baats-erp=0.25.0');
    assert.match(d['Gov-Client-User-Agent'], /^os-family=[^&]+&os-version=/);
    assert.ok('Gov-Client-Local-IPs' in d && 'Gov-Client-MAC-Addresses' in d);
    const w = filing.fraudHeaders(admin, { ...opts, vendorPublicIp: '203.0.113.6' }, { ...browser, ip: '198.51.100.7', port: 443, userAgent: 'Mozilla/5.0', deviceId: undefined });
    assert.equal(w['Gov-Client-Connection-Method'], 'WEB_APP_VIA_SERVER');
    assert.deepEqual([w['Gov-Client-Public-IP'], w['Gov-Client-Public-Port'], w['Gov-Vendor-Forwarded'], w['Gov-Client-Browser-JS-User-Agent']],
      ['198.51.100.7', '443', 'by=203.0.113.6&for=198.51.100.7', 'Mozilla/5.0']);
    assert.match(w['Gov-Client-Device-ID'], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    // The stand-in refuses a call without them, as HMRC's checks would flag it.
    const bare = await filingStandinFetch(fetch)(`${HMRC_STANDIN}/organisations/vat/123456789/obligations?status=O`, { headers: { accept: 'application/vnd.hmrc.1.0+json', authorization: 'Bearer x' } });
    assert.equal(bare.status, 401);
  });
});

async function signInConnection(companyId: string) {
  const vrn = companyId === uk2 ? '987654321' : '123456789';
  const c = await tx(admin, (q) => filing.createConnection(q, admin, opts, companyId, { authority: 'hmrc', environment: 'standin', identifier: vrn }));
  return signIn(c.id);
}

describe('Pakistan: FBR digital invoicing', () => {
  it('posts an issued e-invoice to the FBR and prints the FBR invoice number and QR code', async () => {
    const khi = await party('Karachi Retail', true, pak, 'PK', 'PKR', '7654321-0', { province: 'Sindh', street: 'Shahrah-e-Faisal', city: 'Karachi' });
    const inv = await invoice(pak, { kind: 'sales_invoice', partyId: khi, date: '2026-07-10', lines: [line(100000, 'ST18', { itemId: item })] });
    const e = await tx(admin, (q) => einv.issue(q, admin, inv.id));
    assert.equal(JSON.parse((await tx(admin, (q) => one(q, 'SELECT xml FROM fin.einvoices WHERE id = $1', [e.id]))).xml).sellerNTNCNIC, '1234567');
    await assert.rejects(tx(admin, (q) => filing.sendEinvoice(q, admin, opts, e.id)), /connect the company to the FBR/);
    await assert.rejects(tx(admin, (q) => filing.createConnection(q, admin, opts, pak, { authority: 'fbr', environment: 'standin', identifier: '1234567-8' })), /security token/);
    const c = await tx(admin, (q) => filing.createConnection(q, admin, opts, pak, { authority: 'fbr', environment: 'standin', identifier: '1234567-8', token: 'standin-token-123' }));
    assert.deepEqual([c.identifier, c.status], ['1234567', 'connected']);
    const r = await tx(admin, (q) => filing.sendEinvoice(q, admin, opts, e.id));
    assert.equal(r.status, 'accepted');
    assert.match(r.asp_reference, /^1234567DI\d{13}$/);
    assert.equal(r.authority_qr, r.asp_reference);
    const sent = await tx(admin, (q) => one(q, 'SELECT request FROM fin.tax_submissions WHERE einvoice_id = $1', [e.id]));
    assert.equal(sent.request.scenarioId, 'SN001');
    await assert.rejects(tx(admin, (q) => filing.sendEinvoice(q, admin, opts, e.id)), /already registered/);
    const pdf = await tx(admin, (q) => invoicePdf(q, admin, inv.id));
    const text = streams(pdf.pdf);
    assert.ok(text.includes(`(FBR invoice number ${r.asp_reference})`));
  });
});

describe('India: IRP e-invoice registration', () => {
  it('signs in with the encrypted app key, registers the invoice and keeps the IRN and the signed QR code', async () => {
    const ka = await party('Mysuru Systems', true, ind, 'IN', 'INR', KARNATAKA, { street: '1 Palace Road', city: 'Mysuru', postal_code: '570001' });
    const inv = await invoice(ind, { kind: 'sales_invoice', partyId: ka, date: '2026-05-03', lines: [line(20000, 'I18', { itemId: item })] });
    const e = await tx(admin, (q) => einv.issue(q, admin, inv.id));
    await assert.rejects(tx(admin, (q) => filing.createConnection(q, admin, opts, ind, { authority: 'irp', environment: 'sandbox', identifier: MAHARASHTRA,
      clientId: 'c', clientSecret: 's', username: 'u', password: 'p', publicKey: 'not a key' })), /not a PEM/);
    const c = await tx(admin, (q) => filing.createConnection(q, admin, opts, ind, { authority: 'irp', environment: 'standin', identifier: MAHARASHTRA,
      clientId: 'AABCU9603R', clientSecret: 'secret', username: 'acme_api', password: 'pass@123' }));
    assert.equal(c.status, 'connected');
    const r = await tx(admin, (q) => filing.sendEinvoice(q, admin, opts, e.id));
    assert.equal(r.status, 'accepted', r.asp_message);
    const irn = createHash('sha256').update(`${MAHARASHTRA}2026-27INV${inv.no.toUpperCase()}`).digest('hex');
    assert.equal(r.asp_reference, irn);
    assert.match(r.asp_message, /acknowledgement \d+/);
    const [h, p, sig] = r.authority_qr.split('.');
    assert.ok(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(irpStandinPublicKey(), sig, 'base64url'));
    const qr = JSON.parse(JSON.parse(Buffer.from(p, 'base64url').toString()).data);
    assert.deepEqual([qr.SellerGstin, qr.BuyerGstin, qr.DocNo, qr.Irn, qr.TotInvVal], [MAHARASHTRA, KARNATAKA, inv.no, irn, 23600]);
    const pdf = await tx(admin, (q) => invoicePdf(q, admin, inv.id));
    assert.ok(streams(pdf.pdf).includes(`(IRN ${irn})`));
    // The session key is reused while it lasts.
    const again = await party('Hubli Systems', true, ind, 'IN', 'INR', '29AAACH7409R1ZX', { street: '2 Station Road', city: 'Hubli', postal_code: '580020' });
    const inv2 = await invoice(ind, { kind: 'sales_invoice', partyId: again, date: '2026-05-04', lines: [line(1000, 'I18', { itemId: item })] });
    await tx(admin, (q) => einv.issue(q, admin, inv2.id));
    const all = await tx(admin, (q) => filing.sendPendingEinvoices(q, admin, opts, ind));
    assert.deepEqual([all.sent, all.accepted], [1, 1]);
    const list = await tx(admin, (q) => einv.listEinvoices(q, admin, ind));
    assert.ok(list.filter((x: any) => x.einvoice_id).every((x: any) => x.registered && x.status === 'accepted'));
  });
});

describe('API', () => {
  it('connects, signs in, lists obligations and files with HMRC over HTTP', async () => {
    const off = buildServer({ db: t.db, platformAdminKey: 'k', ai: { secretKey: SECRET.toString('base64') } });
    const on = buildServer({ db: t.db, platformAdminKey: 'k', ai: { secretKey: SECRET.toString('base64') }, connectors: { filingStandin: true, version: '0.25.0' } });
    const login = await on.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant: s.code, email: `admin@${s.code}.test`, password: PASSWORD } });
    const h = { authorization: `Bearer ${login.json().token}`, 'x-client-device-id': browser.deviceId!, 'x-client-timezone': 'UTC+00:00', 'x-client-screens': browser.screens!, 'x-client-window-size': browser.windowSize! };
    const co = await unit('MTD4', 'Acme UK Four', 'GB', 'GBP');
    await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: co, legalName: 'Acme UK Four Ltd', taxRegistrationNo: 'GB444444444', openFrom: `${qYear}-01-01` }));
    const cust = await party('York Retail', true, co, 'GB', 'GBP');
    await invoice(co, { kind: 'sales_invoice', partyId: cust, date: inQ(3), dueDate: inQ(20), lines: [line(300, 'SR')] });
    const payload = { authority: 'hmrc', environment: 'standin', identifier: '444444444' };
    assert.equal((await off.inject({ method: 'POST', url: `/v1/fin/companies/${co}/tax-connections`, headers: h, payload })).statusCode, 422);
    const c = await on.inject({ method: 'POST', url: `/v1/fin/companies/${co}/tax-connections`, headers: h, payload });
    assert.equal(c.statusCode, 201);
    const a = await on.inject({ method: 'POST', url: `/v1/fin/tax-connections/${c.json().id}/hmrc/authorize`, headers: h, payload: { redirectUri: 'http://localhost:3000/console/' } });
    const f = await on.inject({ method: 'POST', url: `/v1/fin/tax-connections/${c.json().id}/hmrc/finish`, headers: h,
      payload: { code: a.json().code, state: a.json().state, redirectUri: 'http://localhost:3000/console/' } });
    assert.equal(f.json().status, 'connected');
    const obs = await on.inject({ method: 'GET', url: `/v1/fin/companies/${co}/mtd/obligations?status=O`, headers: h });
    assert.ok(obs.json().some((o: any) => o.periodKey === Q_KEY));
    const pv = await on.inject({ method: 'GET', url: `/v1/fin/companies/${co}/mtd/returns/${Q_KEY}/preview`, headers: h });
    assert.equal(pv.json().body.netVatDue, 60);
    assert.equal((await on.inject({ method: 'POST', url: `/v1/fin/companies/${co}/mtd/returns`, headers: h, payload: { periodKey: Q_KEY } })).statusCode, 400);
    const sub = await on.inject({ method: 'POST', url: `/v1/fin/companies/${co}/mtd/returns`, headers: h, payload: { periodKey: Q_KEY, declaration: true } });
    assert.equal(sub.statusCode, 201);
    assert.equal(sub.json().status, 'accepted');
    const conns = await on.inject({ method: 'GET', url: `/v1/fin/companies/${co}/tax-connections`, headers: h });
    assert.equal(conns.json()[0].status, 'connected');
    const subs = await on.inject({ method: 'GET', url: `/v1/fin/companies/${co}/tax-submissions`, headers: h });
    assert.equal(subs.json()[0].receipt, sub.json().receipt.formBundleNumber);
    // The headers HMRC got say who and what sent the return.
    assert.equal(subs.json()[0].request.periodKey, Q_KEY);
    await off.close(); await on.close();
  });
});

/** The text drawn in a PDF's page streams. */
function streams(pdf: Buffer): string {
  return [...pdf.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)].map((m) => m[1]).filter((x) => x.includes(' Tj')).join('\n');
}
