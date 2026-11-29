import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { one, type Ctx } from '../src/core/db.ts';
import * as setup from '../src/fin/setup.ts';
import * as docs from '../src/fin/documents.ts';
import * as con from '../src/con/service.ts';
import * as re from '../src/re/service.ts';
import { buildServer } from '../src/api/server.ts';
import { createTestDb, giveRole, PASSWORD, seedOrg, type Seed, type TestDb } from './helpers.ts';

/**
 * Phase 6i: industry extensions. A construction contract billed by interim
 * payment certificates with retention and advance recovery, a subcontractor
 * certified with retention kept back, and a tenancy paid by post-dated cheques
 * through to an early termination. Each step is checked against the ledger.
 */

let t: TestDb;
let s: Seed;
let admin: Ctx;
let co: string;
let client: string, sub: string, tenant: string, shopTenant: string;
const tx = <T>(ctx: Ctx, fn: (tx: any) => Promise<T>) => t.db.withTenant(ctx, fn);
const balance = (codes: string[]) => tx(admin, async (q) =>
  Number((await one(q, `SELECT coalesce(sum(l.debit - l.credit), 0) AS b FROM fin.journal_lines l
     JOIN fin.journals j ON j.id = l.journal_id AND j.status = 'posted' JOIN fin.accounts a ON a.id = l.account_id
    WHERE a.company_id = $1 AND a.code = ANY($2)`, [co, codes])).b));
const party = (code: string, customer: boolean) => tx(admin, async (q) => (await one(q, `INSERT INTO mdm.parties (tenant_id, code, name, normalized_name, is_customer, is_supplier,
    country_code, currency_code, owner_unit_id, status) VALUES (app.tenant(), $1, $1, lower($1), $2, $3, 'AE', 'AED', $4, 'active') RETURNING id`, [code, customer, !customer, co])).id as string);
const open = (invoiceId: string) => tx(admin, (q) => docs.outstanding(q, invoiceId));
const fails = async (p: Promise<unknown>, re_: RegExp) => { await assert.rejects(p, (e: any) => { assert.match(e.message, re_); return true; }); };

before(async () => {
  t = await createTestDb();
  s = await seedOrg(t.db);
  admin = s.adminCtx;
  co = s.units.uae;
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: co, legalName: 'Acme UAE LLC', openFrom: '2026-01-01' }));
  client = await party('Emaar Client LLC', true);
  sub = await party('Gulf Steel Subcontracting', false);
  tenant = await party('Sara Ahmed', true);
  shopTenant = await party('Corner Cafe LLC', true);
});
after(async () => { await t.drop(); });

describe('Phase 6i contracting: certificates, retention, advance and subcontracts', () => {
  let k: any, boq: any[];
  it('sets up the contract with its BOQ and project, takes the advance, and approves a variation', async () => {
    const r = await tx(admin, (q) => con.createContract(q, admin, { companyId: co, code: 'K-101', name: 'Marina villas, shell and core', customerId: client, taxCode: 'SR',
      retentionPct: 10, retentionCapPct: 5, advancePct: 10, defectsMonths: 12, startDate: '2026-01-15',
      boq: [{ itemNo: '1.1', description: 'Excavation', unit: 'm3', quantity: 1000, rate: 50 }, { itemNo: '2.1', description: 'Reinforced concrete', unit: 'm3', quantity: 500, rate: 400 },
        { itemNo: '3.1', description: 'Finishes', unit: 'item', quantity: 1, rate: 250000 }] }));
    k = r.contract; boq = r.boq;
    assert.equal(r.summary.value, 500000);
    const p = await tx(admin, (q) => one(q, 'SELECT code, billing, contract_value FROM prj.projects WHERE id = $1', [k.project_id]));
    assert.equal(p.code, 'K-101'); assert.equal(Number(p.contract_value), 500000);
    await fails(tx(admin, (q) => con.createContract(q, admin, { companyId: co, code: 'K-101', name: 'x', customerId: client, taxCode: 'SR', startDate: '2026-01-15',
      boq: [{ itemNo: '1', description: 'x', unit: 'm', quantity: 1, rate: 1 }] })), /already exists/);

    const adv = await tx(admin, (q) => con.recordAdvance(q, admin, k.id, { date: '2026-01-20', bankAccount: '1010' }));
    assert.equal(Number(adv.amount), 50000);
    await fails(tx(admin, (q) => con.recordAdvance(q, admin, k.id, { date: '2026-01-20', bankAccount: '1010' })), /already recorded/);

    const vo = await tx(admin, (q) => con.addVariation(q, admin, k.id, { description: 'Parking shade structure', quantity: 1, rate: 20000, clientRef: 'VO-C-7' }));
    const no = await tx(admin, (q) => con.addVariation(q, admin, k.id, { description: 'Feature wall', quantity: 1, rate: 8000 }));
    await tx(admin, (q) => con.decideVariation(q, admin, vo.id, true));
    await tx(admin, (q) => con.decideVariation(q, admin, no.id, false));
    await fails(tx(admin, (q) => con.decideVariation(q, admin, vo.id, true)), /already approved/);
    const g = await tx(admin, (q) => con.getContract(q, admin, k.id));
    boq = g.boq;
    assert.equal(g.summary.value, 520000); assert.equal(g.summary.approvedVariations, 20000); assert.equal(g.summary.pendingVariations, 0);
    assert.equal(boq.at(-1).item_no, 'VO-1');
  });

  it('IPC 1 bills the work to date less retention and advance recovery', async () => {
    const item = (no: string) => boq.find((b) => b.item_no === no).id;
    await fails(tx(admin, (q) => con.draftCertificate(q, admin, k.id, { date: '2026-03-31', periodTo: '2026-03-31', progress: [{ boqItemId: item('1.1'), cumulativeQty: 1200 }] })), /more than the BOQ quantity/);
    const d = await tx(admin, (q) => con.draftCertificate(q, admin, k.id, { date: '2026-03-31', periodTo: '2026-03-31', clientRef: 'C-IPC-01',
      progress: [{ boqItemId: item('1.1'), cumulativeQty: 1000 }, { boqItemId: item('2.1'), cumulativeQty: 200 }] }));
    assert.equal(Number(d.cumulative_work), 130000); assert.equal(Number(d.work_this), 130000);
    assert.equal(Number(d.retention_this), 13000);
    assert.equal(Number(d.advance_recovery_this), 12500);        // 130,000 / 520,000 of the 50,000 advance
    assert.equal(Number(d.tax), 6500); assert.equal(Number(d.net_due), 111000);
    const c = await tx(admin, (q) => con.postCertificate(q, admin, d.id));
    assert.equal(c.status, 'posted');
    assert.equal(await open(c.invoice_id), 111000);
    assert.equal(await balance(['1120']), 13000);
    assert.equal(await balance(['4020']), -130000);
    await fails(tx(admin, (q) => con.postCertificate(q, admin, d.id)), /already posted/);
  });

  it('IPC 2 caps retention at 5% of the contract and recovers the advance in proportion', async () => {
    const item = (no: string) => boq.find((b) => b.item_no === no).id;
    await fails(tx(admin, (q) => con.draftCertificate(q, admin, k.id, { date: '2026-04-30', periodTo: '2026-03-31', progress: [] })), /must end after/);
    await fails(tx(admin, (q) => con.draftCertificate(q, admin, k.id, { date: '2026-04-30', periodTo: '2026-04-30', progress: [] })), /nothing to certify/);
    const d = await tx(admin, (q) => con.draftCertificate(q, admin, k.id, { date: '2026-04-30', periodTo: '2026-04-30',
      progress: [{ boqItemId: item('2.1'), cumulativeQty: 500 }, { boqItemId: item('3.1'), cumulativePct: 40 }, { boqItemId: item('VO-1'), cumulativePct: 100 }] }));
    assert.equal(Number(d.cumulative_work), 370000); assert.equal(Number(d.previous_work), 130000); assert.equal(Number(d.work_this), 240000);
    assert.equal(Number(d.retention_cumulative), 26000); assert.equal(Number(d.retention_this), 13000);   // capped: 5% of 520,000
    assert.equal(Number(d.advance_recovery_this), 23076.92);      // 370/520 of 50,000 = 35,576.92, less 12,500
    assert.equal(Number(d.net_due), 215923.08);
    assert.equal(d.lines.find((l: any) => l.item_no === '1.1').cumulative_amount, 50000);   // carried from IPC 1
    const c = await tx(admin, (q) => con.postCertificate(q, admin, d.id));
    assert.equal(await open(c.invoice_id), 215923.08);
    const g = await tx(admin, (q) => con.getContract(q, admin, k.id));
    assert.equal(g.summary.certified, 370000); assert.equal(g.summary.pctComplete, 71.15);
    assert.equal(g.summary.retentionHeld, 26000); assert.equal(g.summary.advanceToRecover, 14423.08);
    assert.equal(g.summary.clientOwes, 326923.08);
    assert.equal(await balance(['1120']), 26000);
    assert.equal(await balance(['2100']), -18500);                // output VAT on the full work certified
  });

  it('certifies a subcontractor with retention kept back, and pays the retention', async () => {
    await fails(tx(admin, (q) => con.createSubcontract(q, admin, k.id, { code: 'SC-1', description: 'Steel', supplierId: client, value: 100000, taxCode: 'SR' })), /must be a supplier/);
    const sc = await tx(admin, (q) => con.createSubcontract(q, admin, k.id, { code: 'SC-1', description: 'Structural steel', supplierId: sub, value: 100000, retentionPct: 10, taxCode: 'SR' }));
    const c1 = await tx(admin, (q) => con.certifySubcontract(q, admin, sc.id, { date: '2026-03-31', cumulativePct: 30, supplierRef: 'GS-INV-55' }));
    assert.equal(Number(c1.work_this), 30000); assert.equal(Number(c1.retention_this), 3000);
    assert.equal(await open(c1.invoice_id), 28500);              // 31,500 with VAT less 3,000 retention
    await fails(tx(admin, (q) => con.certifySubcontract(q, admin, sc.id, { date: '2026-04-30', cumulativePct: 30 })), /nothing to certify/);
    const c2 = await tx(admin, (q) => con.certifySubcontract(q, admin, sc.id, { date: '2026-04-30', cumulativePct: 100 }));
    assert.equal(Number(c2.work_this), 70000); assert.equal(Number(c2.retention_this), 7000);
    assert.equal(await balance(['2060']), -10000);
    await fails(tx(admin, (q) => con.paySubRetention(q, admin, sc.id, { date: '2026-05-10', bankAccount: '1010', amount: 12000 })), /10000\.00 of retention is held/);
    await tx(admin, (q) => con.paySubRetention(q, admin, sc.id, { date: '2026-05-10', bankAccount: '1010', amount: 10000 }));
    assert.equal(await balance(['2060']), 0);
    const g = await tx(admin, (q) => con.getContract(q, admin, k.id));
    assert.equal(g.subcontracts[0].status, 'completed');
    assert.equal(g.summary.subcontracts.certified, 100000); assert.equal(g.summary.subcontracts.retentionHeld, 0);
    assert.equal(g.summary.revenue, 370000); assert.equal(g.summary.cost, 100000); assert.equal(g.summary.margin, 270000);
  });

  it('completes the contract and receives half the retention', async () => {
    const g = await tx(admin, (q) => con.completeContract(q, admin, k.id, '2026-06-30'));
    assert.equal(g.summary.defectsEnd, '2027-06-30');
    await fails(tx(admin, (q) => con.receiveRetention(q, admin, k.id, { date: '2026-07-15', bankAccount: '1010', amount: 30000 })), /holds 26000\.00/);
    await fails(tx(admin, (q) => con.receiveRetention(q, admin, k.id, { date: '2026-07-15', bankAccount: '1050', amount: 13000 })), /cash or bank/);
    await tx(admin, (q) => con.receiveRetention(q, admin, k.id, { date: '2026-07-15', bankAccount: '1010', amount: 13000 }));
    assert.equal(await balance(['1120']), 13000);
    const after_ = await tx(admin, (q) => con.getContract(q, admin, k.id));
    assert.equal(after_.summary.retentionHeld, 13000); assert.equal(after_.summary.retentionReceived, 13000);
    await tx(admin, (q) => con.receiveRetention(q, admin, k.id, { date: '2026-12-20', bankAccount: '1010', amount: 13000, reference: 'Final retention after the defects period' }));
    assert.equal(await balance(['1120']), 0);
  });
});

describe('Phase 6i property leasing: cheques, rent, deposits and early termination', () => {
  let units: Record<string, any>, l: any, sched: any[], cheques: any[];
  it('sets up a property and a tenancy with its rent schedule', async () => {
    await tx(admin, (q) => re.createProperty(q, admin, { companyId: co, code: 'MT', name: 'Marina Tower', city: 'Dubai', plotNo: '392-118',
      units: [{ code: '101', unitType: 'apartment', bedrooms: 2, areaSqm: 110, marketRent: 90000 }, { code: '102', unitType: 'apartment', marketRent: 85000 },
        { code: 'S1', unitType: 'shop', marketRent: 150000 }] }));
    const props = await tx(admin, (q) => re.listProperties(q, admin, co));
    units = Object.fromEntries(props[0].units.map((u: any) => [u.code, u]));
    await fails(tx(admin, (q) => re.createLease(q, admin, { companyId: co, unitId: units['101'].id, customerId: tenant, startDate: '2026-03-01', endDate: '2027-03-15',
      annualRent: 120000, installments: 4, taxCode: 'EX' })), /whole months/);
    await fails(tx(admin, (q) => re.createLease(q, admin, { companyId: co, unitId: units['101'].id, customerId: tenant, startDate: '2026-03-01', endDate: '2027-02-28',
      annualRent: 120000, installments: 5, taxCode: 'EX' })), /1, 2, 3, 4, 6 or 12/);
    l = await tx(admin, (q) => re.createLease(q, admin, { companyId: co, unitId: units['101'].id, customerId: tenant, startDate: '2026-03-01', endDate: '2027-02-28',
      annualRent: 120000, installments: 4, taxCode: 'EX', deposit: 6000 }));
    assert.match(l.no, /^TC-2026-/);
    await fails(tx(admin, (q) => re.createLease(q, admin, { companyId: co, unitId: units['101'].id, customerId: shopTenant, startDate: '2026-06-01', endDate: '2026-11-30',
      annualRent: 100000, installments: 1, taxCode: 'EX' })), /is let under/);
    const a = await tx(admin, (q) => re.activateLease(q, admin, l.id, { registrationNo: 'EJ-0042-2026' }));
    sched = a.schedule;
    assert.deepEqual(sched.map((x: any) => [x.due_date.toISOString().slice(0, 10), Number(x.amount)]),
      [['2026-03-01', 30000], ['2026-06-01', 30000], ['2026-09-01', 30000], ['2026-12-01', 30000]]);
    assert.equal(a.lease.registration_no, 'EJ-0042-2026');
  });

  it('takes the post-dated cheques and the deposit, then invoices and earns March', async () => {
    cheques = await tx(admin, (q) => re.receiveCheques(q, admin, l.id, { date: '2026-02-20', cheques: ['2026-03-01', '2026-06-01', '2026-09-01', '2026-12-01']
      .map((d, i) => ({ chequeNo: `00045${i + 1}`, bankName: 'Emirates NBD', dueDate: d, amount: 30000 })) }));
    assert.equal(cheques.filter((c: any) => c.schedule_id).length, 4);
    assert.equal(await balance(['1050']), 120000);
    await fails(tx(admin, (q) => re.receiveCheques(q, admin, l.id, { date: '2026-02-20', cheques: [{ chequeNo: '000451', bankName: 'Emirates NBD', dueDate: '2026-03-01', amount: 30000 }] })), /already recorded/);
    await tx(admin, (q) => re.receiveDeposit(q, admin, l.id, { date: '2026-02-20', bankAccount: '1010', amount: 6000 }));
    await fails(tx(admin, (q) => re.receiveDeposit(q, admin, l.id, { date: '2026-02-20', bankAccount: '1010', amount: 1 })), /deposit of 6000\.00/);
    assert.equal(await balance(['2320']), -6000);

    const inv = await tx(admin, (q) => re.invoiceDueRent(q, admin, co, { upTo: '2026-03-01' }));
    assert.equal(inv.invoiced, 1); assert.equal(inv.invoices[0].settled_from_cheque, 30000); assert.equal(inv.invoices[0].open, 0);
    assert.equal((await tx(admin, (q) => re.invoiceDueRent(q, admin, co, { upTo: '2026-03-01' }))).invoiced, 0);
    await tx(admin, (q) => re.depositCheque(q, admin, cheques[0].id, { date: '2026-03-01', bankAccount: '1010' }));
    await fails(tx(admin, (q) => re.depositCheque(q, admin, cheques[1].id, { date: '2026-03-01', bankAccount: '1010' })), /on or after its date/);
    assert.equal(await balance(['1050']), 90000);

    const m = await tx(admin, (q) => re.recogniseRent(q, admin, co, { month: '2026-03' }));
    assert.equal(m.amount, 10191.78);                           // 120,000 x 31 / 365
    assert.equal((await tx(admin, (q) => re.recogniseRent(q, admin, co, { month: '2026-03' }))).leases, 0);
    assert.equal(await balance(['4030']), -10191.78);
    assert.equal(await balance(['2300']), -19808.22);
  });

  it('bills a bounced cheque again, with the charge, and a replacement pays it', async () => {
    await tx(admin, (q) => re.invoiceDueRent(q, admin, co, { upTo: '2026-06-01' }));
    await tx(admin, (q) => re.depositCheque(q, admin, cheques[1].id, { date: '2026-06-01', bankAccount: '1010' }));
    const b = await tx(admin, (q) => re.bounceCheque(q, admin, cheques[1].id, { date: '2026-06-03', reason: 'insufficient funds', charge: 500 }));
    assert.equal(b.status, 'bounced');
    assert.equal(await open(b.bounce_invoice_id), 30500);
    assert.equal(await balance(['1050']), 60000);                // the two cheques still held
    const roll = await tx(admin, (q) => re.rentRoll(q, admin, co, { date: '2026-06-15' }));
    const u101 = roll.units.find((u: any) => u.code === '101');
    assert.equal(u101.arrears, 30500); assert.equal(u101.cheques_held, 2); assert.equal(u101.deposit_held, 6000);
    assert.equal(roll.summary.occupancyPct, 33.33); assert.equal(roll.summary.rentRoll, 120000); assert.equal(roll.summary.vacancyLoss, 235000);
    assert.equal(roll.summary.bouncedNotReplaced, 1);
    await tx(admin, (q) => re.replaceCheque(q, admin, cheques[1].id, { date: '2026-06-05', chequeNo: '777001', bankName: 'ADCB', dueDate: '2026-06-05', amount: 30500 }));
    assert.equal(await open(b.bounce_invoice_id), 0);
    assert.equal((await tx(admin, (q) => re.rentRoll(q, admin, co, { date: '2026-06-15' }))).summary.bouncedNotReplaced, 0);
  });

  it('ends the tenancy early: stops the last instalment, hands back its cheque and earns what was billed', async () => {
    await fails(tx(admin, (q) => re.terminateLease(q, admin, l.id, { date: '2026-02-15', reason: 'x' })), /within the term/);
    const g = await tx(admin, (q) => re.terminateLease(q, admin, l.id, { date: '2026-10-31', reason: 'tenant relocating' }));
    assert.equal(g.lease.status, 'terminated');
    assert.deepEqual(g.schedule.map((x: any) => x.cancelled), [false, false, false, true]);
    const last = g.cheques.find((c: any) => c.cheque_no === '000454');
    assert.equal(last.status, 'returned'); assert.equal(last.bounce_open, 0);
    // Rent to 31 October is 120,000 x 245 / 365; the third instalment (to 30 November) is kept in full.
    assert.equal(await balance(['4030']), -90000);
    await tx(admin, (q) => re.invoiceDueRent(q, admin, co, { upTo: '2026-10-31' }));   // the third instalment, still due
    assert.equal(await balance(['2300']), 0);
    await fails(tx(admin, (q) => re.refundDeposit(q, admin, l.id, { date: '2026-11-05', bankAccount: '1010', refund: 5000, keep: 1000 })), /say why/);
    await tx(admin, (q) => re.refundDeposit(q, admin, l.id, { date: '2026-11-05', bankAccount: '1010', refund: 5000, keep: 1000, reason: 'repainting' }));
    assert.equal(await balance(['2320']), 0);
    assert.equal(await balance(['4100']), -1500);                // the cheque charge and the deposit kept
  });

  it('renews a commercial tenancy with monthly rent and VAT', async () => {
    const shop = await tx(admin, (q) => re.createLease(q, admin, { companyId: co, unitId: units.S1.id, customerId: shopTenant, startDate: '2026-01-01', endDate: '2026-12-31',
      annualRent: 150000, installments: 12, taxCode: 'SR' }));
    await tx(admin, (q) => re.activateLease(q, admin, shop.id));
    const r = await tx(admin, (q) => re.renewLease(q, admin, shop.id, { annualRent: 160000 }));
    assert.equal(r.start_date.toISOString().slice(0, 10), '2027-01-01'); assert.equal(r.end_date.toISOString().slice(0, 10), '2027-12-31');
    await fails(tx(admin, (q) => re.renewLease(q, admin, shop.id, { annualRent: 170000 })), /already renewed/);
    const a = await tx(admin, (q) => re.activateLease(q, admin, r.id));
    assert.equal(a.schedule.length, 12); assert.equal(Number(a.schedule[0].amount), 13333.33); assert.equal(Number(a.schedule[11].amount), 13333.37);
    const inv = await tx(admin, (q) => re.invoiceDueRent(q, admin, co, { upTo: '2026-01-31' }));
    assert.equal(inv.invoiced, 1); assert.equal(inv.invoices[0].gross, 13125);   // 12,500 and 5% VAT
  });
});

describe('Phase 6i through the API', () => {
  it('serves the rent roll and contracts, and keeps them to people with the permission', async () => {
    const app = buildServer({ db: t.db, platformAdminKey: 'k' });
    const login = async (email: string) => (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant: s.code, email, password: PASSWORD } })).json().token;
    const tok = await login(`admin@${s.code}.test`);
    const roll = await app.inject({ method: 'GET', url: `/v1/re/companies/${co}/rent-roll?date=2026-06-15`, headers: { authorization: `Bearer ${tok}` } });
    assert.equal(roll.statusCode, 200); assert.equal(roll.json().summary.units, 3);
    const list = await app.inject({ method: 'GET', url: `/v1/con/companies/${co}/contracts`, headers: { authorization: `Bearer ${tok}` } });
    assert.equal(list.json()[0].code, 'K-101'); assert.equal(list.json()[0].certified, 370000);
    const bad = await app.inject({ method: 'POST', url: `/v1/re/companies/${co}/earn-rent`, headers: { authorization: `Bearer ${tok}` }, payload: { month: '2026-3' } });
    assert.equal(bad.statusCode, 400);
    await giveRole(t.db, s, s.people.salesRep.userId, 'SALES_ONLY', { 'sal.order.manage': {} }, co);
    const other = await login(`salesrep@${s.code}.test`);
    assert.equal((await app.inject({ method: 'GET', url: `/v1/re/companies/${co}/rent-roll`, headers: { authorization: `Bearer ${other}` } })).statusCode, 403);
    await app.close();
  });
});
