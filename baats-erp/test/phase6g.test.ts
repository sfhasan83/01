import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { one, type Ctx } from '../src/core/db.ts';
import * as setup from '../src/fin/setup.ts';
import * as docs from '../src/fin/documents.ts';
import * as tax from '../src/fin/tax.ts';
import * as einv from '../src/fin/einvoice.ts';
import * as country from '../src/fin/country.ts';
import { canadaTerminationPay, validBusinessNumber } from '../src/fin/northamerica.ts';
import { australiaRedundancy, validAbn, validIrd } from '../src/fin/oceania.ts';
import { annualisedWithholding, australiaAnnual, newZealandAnnual, usFederalAnnual } from '../src/hr/incometax.ts';
import * as hr from '../src/hr/service.ts';
import * as org from '../src/org/service.ts';
import { createTestDb, seedOrg, type Seed, type TestDb } from './helpers.ts';

/**
 * Phase 6g: the United States, Canada, Australia and New Zealand.
 */

let t: TestDb;
let s: Seed;
let admin: Ctx;
let us: string, ca: string, au: string, nz: string;

const tx = <T>(ctx: Ctx, fn: (tx: any) => Promise<T>) => t.db.withTenant(ctx, fn);
const balance = (company: string, codes: string[]) => tx(admin, async (q) =>
  Number((await one(q, `SELECT coalesce(sum(l.debit - l.credit), 0) AS b FROM fin.journal_lines l
     JOIN fin.journals j ON j.id = l.journal_id AND j.status = 'posted' JOIN fin.accounts a ON a.id = l.account_id
    WHERE a.company_id = $1 AND a.code = ANY($2)`, [company, codes])).b));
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
const person = (no: string, unitId: string, nationality: string) =>
  tx(admin, async (q) => (await org.createEmployee(q, admin, { employeeNo: no, firstName: no, lastName: 'Test', unitId, nationality })).id as string);
const contributions = (slip: any) => Object.fromEntries((slip.contributions as any[]).map((x) => [x.code, [x.employee, x.employer]]));

before(async () => {
  t = await createTestDb();
  s = await seedOrg(t.db);
  admin = s.adminCtx;
  us = await unit('US01', 'Acme Inc', 'US', 'USD');
  ca = await unit('CA01', 'Acme Canada', 'CA', 'CAD');
  au = await unit('AU01', 'Acme Australia', 'AU', 'AUD');
  nz = await unit('NZ01', 'Acme New Zealand', 'NZ', 'NZD');
});
after(async () => { await t.drop(); });

describe('the four packs', () => {
  it('checks each country\'s tax number and sets up books', async () => {
    assert.deepEqual([validAbn('51824753556'), validAbn('51824753557'), validIrd('49091850'), validIrd('49091851'), validBusinessNumber('123456782RT0001'), validBusinessNumber('123456789')],
      [true, false, true, false, true, false]);
    const packs = country.packSummary();
    assert.deepEqual(packs.filter((p) => ['AM', 'OC'].includes(p.region)).map((p) => [p.country, p.currency, p.vat]),
      [['US', 'USD', '7.25%'], ['CA', 'CAD', '5%'], ['AU', 'AUD', '10%'], ['NZ', 'NZD', '15%']]);
    assert.equal(packs.find((p) => p.country === 'US')!.contributions.find((c) => c.code === 'SOCIAL_SECURITY')!.annualCap, 184500);
    await assert.rejects(tx(admin, (q) => setup.setupCompany(q, admin, { unitId: au, legalName: 'Acme Pty Ltd', taxRegistrationNo: '51824753557', openFrom: '2026-07-01' })), /ABN/);
    await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: us, legalName: 'Acme Inc', taxRegistrationNo: '12-3456789', openFrom: '2026-01-01' }));
    await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: ca, legalName: 'Acme Canada Ltd', taxRegistrationNo: '123456782RT0001', openFrom: '2026-01-01' }));
    await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: au, legalName: 'Acme Pty Ltd', taxRegistrationNo: '51824753556', openFrom: '2026-07-01' }));
    await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: nz, legalName: 'Acme NZ Ltd', taxRegistrationNo: '49091850', openFrom: '2026-04-01' }));
    const name = async (co: string, code: string) => (await tx(admin, (q) => setup.listAccounts(q, admin, co))).find((a: any) => a.code === code)?.name;
    assert.equal(await name(au, '2240'), 'PAYG Withholding Payable');
    assert.equal(await name(us, '2220'), 'FICA and FUTA Payable');
  });
});

describe('the United States', () => {
  it('summarises sales tax by state and refuses tax on purchases', async () => {
    const la = await party('LA Retail', true, us, 'US', 'USD');
    const ny = await party('NY Media', true, us, 'US', 'USD');
    const reseller = await party('Reseller Co', true, us, 'US', 'USD');
    const sup = await party('Office Depot', false, us, 'US', 'USD');
    await invoice(us, { kind: 'sales_invoice', partyId: la, date: '2026-03-02', lines: [line(1000, 'ST-CA')] });
    await invoice(us, { kind: 'sales_invoice', partyId: ny, date: '2026-03-03', lines: [line(500, 'ST-NY'), line(200, 'NT')] });
    await invoice(us, { kind: 'sales_invoice', partyId: reseller, date: '2026-03-04', lines: [line(3000, 'EXR')] });
    await assert.rejects(invoice(us, { kind: 'purchase_invoice', partyId: sup, date: '2026-03-05', lines: [line(100, 'ST-CA', { account: '5100' })] }), /part of its cost/);
    await invoice(us, { kind: 'purchase_invoice', partyId: sup, date: '2026-03-05', lines: [line(107.25, 'NT', { account: '5100' })] });
    const r = await tx(admin, (q) => tax.computeVatReturn(q, admin, us, '2026-03-01', '2026-03-31'));
    assert.equal(r.form, 'US-SALESTAX');
    assert.deepEqual([r.boxes.CA.amount, r.boxes.CA.vat, r.boxes.NY.amount, r.boxes.NY.vat, r.boxes.EXR.amount, r.boxes.NT.amount], [1000, 72.5, 500, 20, 3000, 200]);
    assert.deepEqual([r.outputTax, r.inputTax, r.netPayable], [92.5, 0, 92.5]);
  });

  it('withholds federal tax by filing status and state tax at the employee\'s rate, and stops Social Security at the wage base', async () => {
    assert.equal(annualisedWithholding(usFederalAnnual, 8000, 'S'), 1218.83);
    assert.equal(annualisedWithholding(usFederalAnnual, 8000, 'M'), 749.25);
    const e = await person('US01', us, 'US');
    const k = await tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: us, startDate: '2026-01-01', basic: 20000, iban: '021000021-123456789' }));
    await assert.rejects(tx(admin, (q) => hr.setContractTax(q, admin, k.id, { taxCode: 'X' })), /filing status is one of S/);
    await tx(admin, (q) => hr.setContractTax(q, admin, k.id, { taxCode: 'S', withholdingPct: 5 }));
    const runs: any[] = [];
    for (let m = 1; m <= 11; m++) runs.push((await tx(admin, (q) => hr.runPayroll(q, admin, { companyId: us, period: `2026-${String(m).padStart(2, '0')}` }))).payslips[0]);
    assert.deepEqual(contributions(runs[0]), { SOCIAL_SECURITY: [1240, 1240], MEDICARE: [290, 290], MEDICARE_ADD: [0, 0], FUTA: [0, 42] });
    assert.deepEqual(contributions(runs[1]).FUTA, [0, 0], 'FUTA stops after the first 7,000');
    assert.deepEqual(contributions(runs[9]).SOCIAL_SECURITY, [279, 279], 'October takes the last 4,500 of the 184,500 wage base');
    assert.deepEqual(contributions(runs[10]).SOCIAL_SECURITY, [0, 0]);
    assert.deepEqual([contributions(runs[9]).MEDICARE_ADD[0], contributions(runs[10]).MEDICARE_ADD[0]], [0, 180], 'Additional Medicare from 200,000 of wages');
    const taxes = Object.fromEntries((runs[0].taxes as any[]).map((x) => [x.code, x.amount]));
    assert.deepEqual(taxes, { TAX: 4317.92, STATE: 1000 });
    assert.match(runs[0].taxes[0].name, /filing status S/);
    assert.equal(Number(runs[0].net), 13152.08);
  });
});

describe('Canada', () => {
  it('prepares the GST34 and charges CPP and EI', async () => {
    const on = await party('Toronto Retail', true, ca, 'CA', 'CAD');
    const ab = await party('Calgary Energy', true, ca, 'CA', 'CAD');
    const sup = await party('Ottawa Supplies', false, ca, 'CA', 'CAD');
    await invoice(ca, { kind: 'sales_invoice', partyId: on, date: '2026-02-02', lines: [line(1000, 'HST13')] });
    await invoice(ca, { kind: 'sales_invoice', partyId: ab, date: '2026-02-03', lines: [line(2000, 'GST'), line(300, 'ZR')] });
    await invoice(ca, { kind: 'purchase_invoice', partyId: sup, date: '2026-02-04', lines: [line(400, 'HST13', { account: '5100' })] });
    const r = await tx(admin, (q) => tax.computeVatReturn(q, admin, ca, '2026-02-01', '2026-02-28'));
    assert.equal(r.form, 'CA-GST34');
    assert.deepEqual([r.boxes['101'].amount, r.boxes['103'].vat, r.boxes['106'].vat, r.boxes['109'].vat], [3300, 230, 52, 178]);
    const e = await person('CA01', ca, 'CA');
    await tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: ca, startDate: '2026-01-01', basic: 5000, withholdingPct: 22, iban: '00011-004-1234567' }));
    const p = (await tx(admin, (q) => hr.runPayroll(q, admin, { companyId: ca, period: '2026-02' }))).payslips[0];
    const c = contributions(p);
    assert.deepEqual([c.CPP, c.EI], [[280.15, 280.15], [81.5, 114.1]]);
    assert.equal(c.CPP2[0], 0, 'CPP2 only above the YMPE');
    assert.equal(Number(p.income_tax), 1100);
    assert.equal(canadaTerminationPay({ basic: 5200, housing: 0 }, '2020-01-01', '2026-02-01', 'termination'), 7200);
    assert.equal(canadaTerminationPay({ basic: 5200, housing: 0 }, '2020-01-01', '2026-02-01', 'resignation'), 0);
  });
});

describe('Australia', () => {
  it('works out PAYG withholding and the superannuation guarantee, and the BAS includes them', async () => {
    assert.equal(australiaAnnual(100000, 'T'), 22788);
    assert.equal(australiaAnnual(28000, 'T'), 1645.8, 'the Medicare levy is shaded in above the low-income threshold');
    assert.equal(annualisedWithholding(australiaAnnual, 8000, 'N') > annualisedWithholding(australiaAnnual, 8000, 'T'), true);
    const e = await person('AU01', au, 'AU');
    await assert.rejects(tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: au, startDate: '2026-07-01', basic: 8000, iban: '0620001234' })), /BSB/);
    await tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: au, startDate: '2026-07-01', basic: 8000, iban: '062000-12345678' }));
    let run = await tx(admin, (q) => hr.runPayroll(q, admin, { companyId: au, period: '2026-08' }));
    const p = run.payslips[0];
    assert.deepEqual(contributions(p), { SUPER_SG: [0, 960] });
    assert.equal(Number(p.income_tax), 1792.33);
    run = await tx(admin, (q) => hr.postPayroll(q, admin, run.id));
    const cust = await party('Sydney Traders', true, au, 'AU', 'AUD', '51824753556', { street: '1 George St', city: 'Sydney', postal_code: '2000' });
    const sup = await party('Melbourne Supplies', false, au, 'AU', 'AUD');
    await invoice(au, { kind: 'sales_invoice', partyId: cust, date: '2026-08-10', dueDate: '2026-09-09', lines: [line(5000, 'GST'), line(1000, 'FRE')] });
    await invoice(au, { kind: 'purchase_invoice', partyId: sup, date: '2026-08-11', lines: [line(2000, 'GST', { account: '5100' }), line(3000, 'CAP', { account: '5100' })] });
    const r = await tx(admin, (q) => tax.computeVatReturn(q, admin, au, '2026-07-01', '2026-09-30'));
    assert.equal(r.form, 'AU-BAS');
    const v = (k: string) => [r.boxes[k].amount, r.boxes[k].vat];
    assert.deepEqual([v('G1'), v('G3'), v('G10'), v('G11'), v('1A'), v('1B'), v('W1'), v('W2'), v('9')],
      [[6500, 0], [1000, 0], [3300, 0], [2200, 0], [0, 500], [0, 500], [8000, 0], [0, 1792.33], [0, 1792.33]]);
    assert.equal(australiaRedundancy({ basic: 5200, housing: 0 }, '2020-01-01', '2026-08-01', 'termination'), 13200);
  });

  it('issues a Peppol PINT A-NZ e-invoice with the ABN', async () => {
    const list = await tx(admin, (q) => einv.listEinvoices(q, admin, au));
    const id = list.find((x: any) => x.party_name === 'Sydney Traders')!.invoice_id;
    let p = await tx(admin, (q) => einv.preview(q, admin, id));
    assert.ok(p.problems.some((x: any) => /postal code/.test(x.message)));
    await tx(admin, (q) => einv.updateCompanyDetails(q, admin, au, { street: '100 Collins St', city: 'Melbourne', postalCode: '3000', iban: '062000-12345678' }));
    p = await tx(admin, (q) => einv.preview(q, admin, id));
    assert.deepEqual(p.problems, []);
    for (const re of [/billing-1@aunz-1/, /<cbc:EndpointID schemeID="0151">51824753556</, /<cbc:CompanyID schemeID="0151">51824753556</, /<cbc:ID>GST<\/cbc:ID>/,
      /<cbc:PaymentMeansCode>30</, /<cbc:ID>062000<\/cbc:ID>/]) assert.match(p.xml!, re);
    const e = await tx(admin, (q) => einv.issue(q, admin, id));
    assert.equal(e.profile, 'pint-anz-1.0');
  });
});

describe('New Zealand', () => {
  it('prepares the GST101A and runs PAYE with a student loan, ACC and KiwiSaver', async () => {
    assert.equal(newZealandAnnual(72000, 'M'), 13820.5);
    const cust = await party('Auckland Retail', true, nz, 'NZ', 'NZD');
    const exp = await party('Sydney Buyer', true, nz, 'AU', 'NZD');
    const sup = await party('Wellington Supplies', false, nz, 'NZ', 'NZD');
    await invoice(nz, { kind: 'sales_invoice', partyId: cust, date: '2026-05-05', lines: [line(2000, 'GST')] });
    await invoice(nz, { kind: 'sales_invoice', partyId: exp, date: '2026-05-06', lines: [line(1000, 'EXP')] });
    await invoice(nz, { kind: 'purchase_invoice', partyId: sup, date: '2026-05-07', lines: [line(600, 'GST', { account: '5100' })] });
    const r = await tx(admin, (q) => tax.computeVatReturn(q, admin, nz, '2026-05-01', '2026-06-30'));
    assert.equal(r.form, 'NZ-GST101A');
    assert.deepEqual([r.boxes['5'].amount, r.boxes['6'].amount, r.boxes['7'].amount, r.boxes['8'].vat, r.boxes['11'].amount, r.boxes['12'].vat, r.boxes['15'].vat],
      [3300, 1000, 2300, 300, 690, 90, 210]);
    const e = await person('NZ01', nz, 'NZ');
    await tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: nz, startDate: '2026-04-01', basic: 6000, taxCode: 'M SL', iban: '12-3140-0123456-00' }));
    const p = (await tx(admin, (q) => hr.runPayroll(q, admin, { companyId: nz, period: '2026-05' }))).payslips[0];
    assert.deepEqual(contributions(p), { ACC_EARNERS: [100.2, 0], KIWISAVER: [210, 210] });
    assert.equal(Number(p.income_tax), 1630.43);
    await assert.rejects(tx(admin, (q) => hr.saveContributionRule(q, admin, nz, { code: 'ACC_EARNERS', annualThreshold: 200000 })), /below the yearly cap/);
  });
});
