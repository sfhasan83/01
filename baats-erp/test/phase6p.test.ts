import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { type Ctx } from '../src/core/db.ts';
import * as setup from '../src/fin/setup.ts';
import * as hr from '../src/hr/service.ts';
import * as org from '../src/org/service.ts';
import { canadaMonth, franceNeutralRate, germanIncomeTax, germanyMonth, usFederalMonth, usStateMonth } from '../src/hr/payroll_tax.ts';
import { buildServer } from '../src/api/server.ts';
import { createTestDb, PASSWORD, seedOrg, type Seed, type TestDb } from './helpers.ts';

/**
 * Phase 6p: payroll depth. Income tax from the official formulas: the US Form
 * W-4 steps 2 to 4 and state withholding, Canada's T4127 for Ontario, British
 * Columbia and Alberta, German Lohnsteuer by tax class with the solidarity
 * surcharge and church tax, and France's neutral rate grid. The expected
 * figures were worked by hand from the published tables.
 */

let t: TestDb;
let s: Seed;
let admin: Ctx;
let us: string, ca: string, de: string, fr: string;

const tx = <T>(ctx: Ctx, fn: (tx: any) => Promise<T>) => t.db.withTenant(ctx, fn);
const unit = (code: string, name: string, countryCode: string, currencyCode: string) =>
  tx(admin, async (q) => (await org.createUnit(q, admin, { typeCode: 'company', parentId: s.units.root, code, name, countryCode, currencyCode })).id as string);
const person = (no: string, unitId: string, nationality: string) =>
  tx(admin, async (q) => (await org.createEmployee(q, admin, { employeeNo: no, firstName: no, lastName: 'Test', unitId, nationality })).id as string);
const taxesOf = (p: any) => Object.fromEntries((p.taxes as any[]).map((x) => [x.code, x.amount]));
// Each company has one employee when its payroll is run here.
const run = async (company: string, period: string, _no: string) => (await tx(admin, (q) => hr.runPayroll(q, admin, { companyId: company, period }))).payslips[0];

before(async () => {
  t = await createTestDb();
  s = await seedOrg(t.db);
  admin = s.adminCtx;
  us = await unit('PT-US', 'Acme US', 'US', 'USD');
  ca = await unit('PT-CA', 'Acme Canada', 'CA', 'CAD');
  de = await unit('PT-DE', 'Acme Deutschland', 'DE', 'EUR');
  fr = await unit('PT-FR', 'Acme France', 'FR', 'EUR');
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: us, legalName: 'Acme US Inc', taxRegistrationNo: '12-3456789', openFrom: '2026-01-01' }));
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: ca, legalName: 'Acme Canada Ltd', taxRegistrationNo: '123456782RT0001', openFrom: '2026-01-01' }));
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: de, legalName: 'Acme GmbH', taxRegistrationNo: 'DE123456789', openFrom: '2026-01-01' }));
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: fr, legalName: 'Acme SAS', taxRegistrationNo: 'FR12123456789', openFrom: '2026-01-01' }));
});
after(async () => { await t.drop(); });

describe('United States: Form W-4 and state withholding', () => {
  it('follows the W-4 steps through Publication 15-T', () => {
    assert.equal(usFederalMonth(8000, 'S'), 1024.17, '96,000 less the 16,100 standard deduction');
    assert.equal(usFederalMonth(8000, 'M'), 596.67);
    assert.equal(usFederalMonth(8000, 'S', { multipleJobs: true }), 1450.58, 'step 2 halves the brackets and the standard deduction');
    assert.equal(usFederalMonth(8000, 'S', { dependents: 2000, extra: 50 }), 907.5, 'step 3 comes off the year, step 4(c) is added each month');
    assert.equal(usFederalMonth(8000, 'S', { otherIncome: 12000, deductions: 6000 }), 1134.17);
    assert.equal(usFederalMonth(1000, 'S', { dependents: 4000 }), 0);
  });

  it('withholds for the work state', () => {
    assert.deepEqual(usStateMonth('TX', 8000, 'S'), { name: 'TX has no state income tax on wages', amount: 0 });
    assert.equal(usStateMonth('IL', 8000, 'S', 1).amount, 383.93);
    assert.equal(usStateMonth('CA', 8000, 'S').amount, 443.3);
    assert.equal(usStateMonth('NY', 8000, 'M', 2).amount, 329.56);
    assert.throws(() => usStateMonth('OR', 8000, 'S'), /not calculated yet/);
  });

  it('runs payroll from the contract\'s W-4 and state, and lets a rate stand in for the state', async () => {
    const e = await person('PT-US1', us, 'US');
    await assert.rejects(tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: us, startDate: '2026-01-01', basic: 8000, iban: '021000021-123456789',
      profile: { taxClass: 1 } })), /not a tax detail/);
    const k = await tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: us, startDate: '2026-01-01', basic: 8000, iban: '021000021-123456789',
      taxCode: 'S', profile: { dependents: 2000, extra: 50, state: 'ca' } }));
    assert.deepEqual(k.tax_profile, { dependents: 2000, extra: 50, state: 'CA' });
    let p = await run(us, '2026-03', 'PT-US1');
    assert.deepEqual(taxesOf(p), { TAX: 907.5, STATE: 443.3 });
    assert.match(p.taxes[0].name, /step 3 2000, extra 50/);
    await tx(admin, (q) => hr.setContractTax(q, admin, k.id, { withholdingPct: 4 }));
    p = await run(us, '2026-03', 'PT-US1');
    assert.deepEqual(taxesOf(p), { TAX: 907.5, STATE: 320 }, 'the rate wins over the state formula');
    await tx(admin, (q) => hr.setContractTax(q, admin, k.id, { withholdingPct: null, profile: { state: 'TX' } }));
    p = await run(us, '2026-03', 'PT-US1');
    assert.deepEqual(taxesOf(p), { TAX: 1024.17 }, 'a new profile replaces the old one');
  });
});

describe('Canada: T4127', () => {
  it('works out federal and provincial tax with the CPP and EI credits', () => {
    const c = { cpp: 339.65, cpp2: 0, ei: 97.8 };
    assert.deepEqual(canadaMonth(6000, 'ON', c), { federal: 638.6, provincial: 335.78, name: 'Ontario' });
    assert.equal(canadaMonth(6000, 'BC', c).provincial, 271.83);
    assert.equal(canadaMonth(6000, 'AB', c).provincial, 310.07);
    assert.ok(canadaMonth(6000, 'ON', { ...c, federalClaim: 30000 }).federal < 638.6, 'a larger TD1 claim lowers the tax');
    assert.throws(() => canadaMonth(6000, 'QC', c), /not calculated yet/);
  });

  it('needs the province or a rate, and runs payroll from the CPP and EI on the payslip', async () => {
    const e = await person('PT-CA1', ca, 'CA');
    const k = await tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: ca, startDate: '2026-01-01', basic: 6000, iban: '00011-004-1234567' }));
    await assert.rejects(tx(admin, (q) => hr.runPayroll(q, admin, { companyId: ca, period: '2026-02' })), /province of employment/);
    await assert.rejects(tx(admin, (q) => hr.setContractTax(q, admin, k.id, { profile: { province: 'XX' } })), /two-letter code/);
    await tx(admin, (q) => hr.setContractTax(q, admin, k.id, { profile: { province: 'on' } }));
    const p = await run(ca, '2026-02', 'PT-CA1');
    const cpp = (p.contributions as any[]).find((c) => c.code === 'CPP').employee, ei = (p.contributions as any[]).find((c) => c.code === 'EI').employee;
    assert.deepEqual([cpp, ei], [339.65, 97.8]);
    assert.deepEqual(taxesOf(p), { FED: 638.6, PROV: 335.78 });
  });
});

describe('Germany: Lohnsteuer', () => {
  it('applies the 2026 tariff and the tax classes', () => {
    assert.deepEqual([germanIncomeTax(12348), germanIncomeTax(36582), germanIncomeTax(100000), germanIncomeTax(300000)], [0, 6147, 30864, 115529]);
    assert.deepEqual(germanyMonth(4000, { taxClass: 1, church: true, state: 'NW', social: 846 }), { lohnsteuer: 512.25, soli: 0, church: 46.1 });
    assert.equal(germanyMonth(4000, { taxClass: 3, social: 846 }).lohnsteuer, 192.16, 'class III splits the income');
    assert.equal(germanyMonth(4000, { taxClass: 5, social: 846 }).lohnsteuer, 929);
    assert.deepEqual(germanyMonth(15000, { taxClass: 1, social: 1300 }), { lohnsteuer: 4781.66, soli: 262.99, church: 0 }, 'the surcharge above the exemption');
    assert.equal(germanyMonth(4000, { taxClass: 1, church: true, state: 'BY', social: 846 }).church, 40.98, '8% in Bavaria');
  });

  it('runs payroll by tax class with the social insurance on the payslip', async () => {
    const e = await person('PT-DE1', de, 'DE');
    const k = await tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: de, startDate: '2026-01-01', basic: 4000, iban: 'DE89370400440532013000' }));
    await assert.rejects(tx(admin, (q) => hr.runPayroll(q, admin, { companyId: de, period: '2026-02' })), /tax class/);
    await assert.rejects(tx(admin, (q) => hr.setContractTax(q, admin, k.id, { profile: { taxClass: 7 } })), /1 to 6/);
    await tx(admin, (q) => hr.setContractTax(q, admin, k.id, { profile: { taxClass: 1, church: true, state: 'NW' } }));
    const p = await run(de, '2026-02', 'PT-DE1');
    assert.equal(Number(p.employee_contributions), 846);
    assert.deepEqual(taxesOf(p), { LST: 512.25, SOLI: 0, KIST: 46.1 });
  });
});

describe('France: neutral rate', () => {
  it('uses the DGFiP rate once it arrives and the neutral grid until then', async () => {
    assert.deepEqual([franceNeutralRate(1500), franceNeutralRate(2500), franceNeutralRate(60000)], [0, 5.3, 43]);
    const e = await person('PT-FR1', fr, 'FR');
    const k = await tx(admin, (q) => hr.createContract(q, admin, { employeeId: e, companyId: fr, startDate: '2026-01-01', basic: 3200, iban: 'FR7630006000011234567890189' }));
    let p = await run(fr, '2026-02', 'PT-FR1');
    const taxable = Number(p.taxable_pay), r = franceNeutralRate(taxable);
    assert.deepEqual(taxesOf(p), { PAS: Math.round(taxable * r) / 100 });
    assert.match(p.taxes[0].name, /neutral rate/);
    await tx(admin, (q) => hr.setContractTax(q, admin, k.id, { withholdingPct: 2.4 }));
    p = await run(fr, '2026-02', 'PT-FR1');
    assert.match(p.taxes[0].name, /DGFiP rate 2.4%/);
  });
});

describe('API', () => {
  it('sets a contract\'s tax profile', async () => {
    const app = buildServer({ db: t.db, platformAdminKey: 'k' });
    const login = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant: s.code, email: `admin@${s.code}.test`, password: PASSWORD } });
    const h = { authorization: `Bearer ${login.json().token}` };
    const e = await person('PT-US2', us, 'US');
    const c = await app.inject({ method: 'POST', url: '/v1/hr/contracts', headers: h,
      payload: { employeeId: e, companyId: us, startDate: '2026-01-01', basic: 5000, iban: '021000021-123456780', taxCode: 'M', profile: { multipleJobs: true, state: 'IL', stateAllowances: 2 } } });
    assert.equal(c.statusCode, 201, c.body);
    assert.deepEqual(c.json().tax_profile, { multipleJobs: true, state: 'IL', stateAllowances: 2 });
    const u = await app.inject({ method: 'PATCH', url: `/v1/hr/contracts/${c.json().id}/tax`, headers: h, payload: { profile: { dependents: -1 } } });
    assert.equal(u.statusCode, 422);
    await app.close();
  });
});
