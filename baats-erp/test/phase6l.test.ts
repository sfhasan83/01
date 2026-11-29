import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { one, type Ctx } from '../src/core/db.ts';
import * as setup from '../src/fin/setup.ts';
import * as mdm from '../src/mdm/service.ts';
import * as inv from '../src/inv/service.ts';
import * as hc from '../src/hc/service.ts';
import { buildServer } from '../src/api/server.ts';
import { createTestDb, giveRole, PASSWORD, seedOrg, type Seed, type TestDb } from './helpers.ts';

/**
 * Phase 6l: clinics. A clinic with its doctors and price list, two insurance plans,
 * appointments that cannot clash, visits whose services split between the patient
 * (co-payment up to a cap, plus what the plan does not cover or has not approved)
 * and the insurer, medicines leaving the pharmacy at cost, claims submitted in a
 * batch, paid in part and rejected in part. Clinical notes stay with clinical staff.
 */

let t: TestDb;
let s: Seed;
let admin: Ctx;
let co: string, patients: string, daman: string, c: any, noor: any, sami: any, gold: any, basic: any, wh: string, amoxItem: string;
const svc: Record<string, any> = {};
const pt: Record<string, any> = {};
const tx = <T>(ctx: Ctx, fn: (tx: any) => Promise<T>) => t.db.withTenant(ctx, fn);
const balance = (codes: string[]) => tx(admin, async (q) =>
  Number((await one(q, `SELECT coalesce(sum(l.debit - l.credit), 0) AS b FROM fin.journal_lines l
     JOIN fin.journals j ON j.id = l.journal_id AND j.status = 'posted' JOIN fin.accounts a ON a.id = l.account_id
    WHERE a.company_id = $1 AND a.code = ANY($2)`, [co, codes])).b));
const party = (code: string) => tx(admin, async (q) => (await one(q, `INSERT INTO mdm.parties (tenant_id, code, name, normalized_name, is_customer,
    country_code, currency_code, owner_unit_id, status) VALUES (app.tenant(), $1, $1, lower($1), true, 'AE', 'AED', $2, 'active') RETURNING id`, [code, co])).id as string);
const fails = async (p: Promise<unknown>, re_: RegExp) => { await assert.rejects(p, (e: any) => { assert.match(e.message, re_); return true; }); };
const r2 = (n: number) => Math.round(n * 100) / 100;
const enc: Record<string, any> = {};
const claimOf = (key: string) => tx(admin, async (q) => one(q, 'SELECT * FROM hc.claims WHERE encounter_id = $1', [enc[key].id]));

before(async () => {
  t = await createTestDb();
  s = await seedOrg(t.db);
  admin = s.adminCtx;
  co = s.units.uae;
  await tx(admin, async (q) => {
    await setup.setupCompany(q, admin, { unitId: co, legalName: 'Acme UAE LLC', openFrom: '2026-01-01' });
    await mdm.createUom(q, admin, { code: 'PK', name: 'Pack' });
    amoxItem = (await mdm.createItem(q, admin, { code: 'AMOX500', name: 'Amoxicillin 500mg x 21', itemType: 'stock', baseUom: 'PK' })).id;
    wh = (await inv.createWarehouse(q, admin, { companyId: co, code: 'PHARM', name: 'Pharmacy' })).id;
    await inv.openingStock(q, admin, { companyId: co, warehouseId: wh, date: '2026-01-01', lines: [{ itemId: amoxItem, qty: 50, unitCost: 10 }] });
  });
  patients = await party('Clinic patients');
  daman = await party('Daman Health Insurance');
});
after(async () => { await t.drop(); });

describe('Phase 6l clinics: from appointment to insurance remittance', () => {
  it('sets up the clinic, its doctors, price list and insurance plans', async () => {
    await fails(tx(admin, (q) => hc.createClinic(q, admin, { companyId: co, code: 'JUM', name: 'Jumeirah Clinic', selfPayPartyId: s.units.uae })), /active customer/);
    c = await tx(admin, (q) => hc.createClinic(q, admin, { companyId: co, code: 'JUM', name: 'Jumeirah Family Clinic', licenceNo: 'DHA-F-1234', selfPayPartyId: patients, warehouseId: wh }));
    noor = await tx(admin, (q) => hc.addPractitioner(q, admin, c.id, { name: 'Dr Noor Hamdan', specialty: 'General practice', slotMinutes: 15 }));
    sami = await tx(admin, (q) => hc.addPractitioner(q, admin, c.id, { name: 'Dr Sami Aziz', specialty: 'Orthopaedics', slotMinutes: 30 }));
    const add = async (input: any) => { svc[input.code] = await tx(admin, (q) => hc.addService(q, admin, c.id, input)); };
    await add({ code: 'CONS', name: 'GP consultation', kind: 'consultation', price: 200, taxCode: 'ZR' });
    await add({ code: 'CBC', name: 'Full blood count', kind: 'lab', price: 80, taxCode: 'ZR' });
    await add({ code: 'MRI', name: 'MRI knee', kind: 'imaging', price: 1500, taxCode: 'ZR', needsApproval: true });
    await add({ code: 'AMOX', name: 'Amoxicillin 500mg', kind: 'drug', price: 30, taxCode: 'ZR', itemId: amoxItem });
    await add({ code: 'WHITE', name: 'Teeth whitening', kind: 'other', price: 500, taxCode: 'SR' });
    await fails(add({ code: 'IBU', name: 'Ibuprofen', kind: 'drug', price: 10, taxCode: 'ZR' }), /stock item/);
    await fails(add({ code: 'CONS', name: 'Again', kind: 'consultation', price: 1, taxCode: 'ZR' }), /already exists/);
    gold = await tx(admin, (q) => hc.createPlan(q, admin, co, { payerId: daman, name: 'Daman Gold', copayPct: 20, copayMax: 50, excludedKinds: ['other'] }));
    basic = await tx(admin, (q) => hc.createPlan(q, admin, co, { payerId: daman, name: 'Daman Basic', copayPct: 10, excludedKinds: ['drug'] }));
    const list = await tx(admin, (q) => hc.listServices(q, admin, c.id));
    assert.equal(list.find((x: any) => x.code === 'AMOX').on_hand, 50);
  });

  it('registers patients with their insurance', async () => {
    await fails(tx(admin, (q) => hc.registerPatient(q, admin, co, { name: 'No Card', planId: gold.id })), /policy\) number/);
    pt.A = await tx(admin, (q) => hc.registerPatient(q, admin, co, { name: 'Aisha Rahman', birthDate: '1990-05-01', gender: 'female', phone: '+971501111111',
      nationalId: '784-1990-1', planId: gold.id, policyNo: 'DG-1001', policyExpiry: '2026-12-31', allergies: 'Penicillin' }));
    pt.B = await tx(admin, (q) => hc.registerPatient(q, admin, co, { name: 'Bilal Khan', planId: basic.id, policyNo: 'DB-2002', policyExpiry: '2026-03-31' }));
    pt.C = await tx(admin, (q) => hc.registerPatient(q, admin, co, { name: 'Chen Wei', planId: basic.id, policyNo: 'DB-3003', policyExpiry: '2027-01-31' }));
    pt.D = await tx(admin, (q) => hc.registerPatient(q, admin, co, { name: 'Dana Fares' }));
    assert.match(pt.A.mrn, /^MRN-\d{4}-00001$/);
    await fails(tx(admin, (q) => hc.registerPatient(q, admin, co, { name: 'Copy', nationalId: '784-1990-1' })), /already registered/);
    assert.equal((await tx(admin, (q) => hc.findPatients(q, admin, co, 'aisha'))).length, 1);
  });

  it('books appointments that do not clash and shows the day\'s free slots', async () => {
    const book = (input: any) => tx(admin, (q) => hc.bookAppointment(q, admin, c.id, { date: '2026-04-02', ...input }));
    const a = await book({ patientId: pt.A.id, practitionerId: noor.id, startTime: '09:00', reason: 'Sore throat' });
    assert.equal(a.minutes, 15);
    await fails(book({ patientId: pt.D.id, practitionerId: noor.id, startTime: '09:10' }), /already sees Aisha Rahman at 09:00/);
    await fails(book({ patientId: pt.A.id, practitionerId: sami.id, startTime: '09:05' }), /already has an appointment at 09:00/);
    const cAppt = await book({ patientId: pt.C.id, practitionerId: sami.id, startTime: '10:00', reason: 'Knee pain' });
    const dAppt = await book({ patientId: pt.D.id, practitionerId: noor.id, startTime: '09:15' });
    await tx(admin, (q) => hc.setAppointmentStatus(q, admin, dAppt.id, 'no_show'));
    const day = await tx(admin, (q) => hc.schedule(q, admin, c.id, '2026-04-02'));
    const n = day.find((d: any) => d.practitioner.id === noor.id)!;
    assert.equal(n.free[0], '08:00'); assert.ok(!n.free.includes('09:00')); assert.ok(n.free.includes('09:15'));
    assert.ok(!day.find((d: any) => d.practitioner.id === sami.id)!.free.includes('10:00'));
    enc.A = await tx(admin, (q) => hc.arrive(q, admin, a.id));
    await fails(tx(admin, (q) => hc.arrive(q, admin, a.id)), /arrived/);
    enc.C = await tx(admin, (q) => hc.arrive(q, admin, cAppt.id));
    enc.B = await tx(admin, (q) => hc.openEncounter(q, admin, c.id, { patientId: pt.B.id, practitionerId: noor.id, date: '2026-04-02' }));
  });

  it('splits a visit: a capped co-payment, a service the plan excludes, and medicines from stock', async () => {
    for (const [code, qty] of [['CONS', 1], ['CBC', 1], ['AMOX', 2], ['WHITE', 1]] as const) await tx(admin, (q) => hc.addLine(q, admin, enc.A.id, { serviceId: svc[code].id, qty }));
    const e = await tx(admin, (q) => hc.getEncounter(q, admin, enc.A.id));
    // Covered 340 before tax, 20% is 68, capped at 50; whitening is not covered (500 + 5% VAT).
    assert.equal(e.copay, 50);
    assert.deepEqual(e.lines.map((l: any) => [l.code, l.patientNet, l.insurerNet]), [['CONS', 29.41, 170.59], ['CBC', 11.76, 68.24], ['AMOX', 8.83, 51.17], ['WHITE', 500, 0]]);
    assert.equal(e.lines[3].why, 'the plan does not cover other');
    assert.deepEqual(e.patientShare, { net: 550, tax: 25, gross: 575 });
    assert.deepEqual(e.insurerShare, { net: 290, tax: 0, gross: 290 });
    await fails(tx(admin, (q) => hc.bill(q, admin, enc.A.id, { cash: 600 })), /record a diagnosis/);
    await fails(tx(admin, (q) => hc.recordClinical(q, admin, enc.A.id, { diagnoses: [{ code: 'sore throat' }] })), /not an ICD-10 code/);
    await tx(admin, (q) => hc.recordClinical(q, admin, enc.A.id, { complaint: 'Sore throat for 3 days', diagnoses: [{ code: 'J06.9', description: 'Acute upper respiratory infection' }],
      notes: 'Allergic to penicillin: switch to azithromycin next time.', vitals: { temp: 38.1, bp: '120/80' } }));
    await fails(tx(admin, (q) => hc.bill(q, admin, enc.A.id, { cash: 500 })), /pays 575.00; 500.00 was given/);
    const b = await tx(admin, (q) => hc.bill(q, admin, enc.A.id, { cash: 600 }));
    assert.equal(b.change, 25); assert.equal(b.cash, 575);
    assert.equal(b.patientInvoice.gross, 575); assert.equal(b.insurerInvoice.gross, 290);
    assert.equal(b.claim.status, 'draft'); assert.equal(Number(b.claim.amount), 290);
    assert.equal(await balance(['1000']), 575);
    assert.equal(await balance(['5050']), 20);          // two packs at 10
    assert.equal(await balance(['4062']), -60);          // pharmacy: 8.83 from the patient, 51.17 from the insurer
    assert.equal(await balance(['4060']), -780);         // 200 + 80 + 500
    const st = await tx(admin, (q) => one(q, 'SELECT qty::float AS q FROM inv.stock WHERE warehouse_id = $1 AND item_id = $2', [wh, amoxItem]));
    assert.equal(st.q, 48);
    await fails(tx(admin, (q) => hc.addLine(q, admin, enc.A.id, { serviceId: svc.CBC.id })), /billed/);
  });

  it('bills an expired policy as self-pay, by card', async () => {
    await tx(admin, (q) => hc.addLine(q, admin, enc.B.id, { serviceId: svc.CONS.id }));
    const e = await tx(admin, (q) => hc.getEncounter(q, admin, enc.B.id));
    assert.equal(e.plan, null); assert.match(e.noCover, /expired on 2026-03-31/);
    const b = await tx(admin, (q) => hc.bill(q, admin, enc.B.id, { card: 200 }));
    assert.equal(b.insurerInvoice, null); assert.equal(b.claim, null); assert.equal(b.payments[0].method, 'card');
    assert.equal(await balance(['1046']), 200);
  });

  it('needs the insurer\'s approval for an MRI before the plan covers it', async () => {
    const l = await tx(admin, (q) => hc.addLine(q, admin, enc.C.id, { serviceId: svc.MRI.id }));
    await tx(admin, (q) => hc.addLine(q, admin, enc.C.id, { serviceId: svc.AMOX.id }));
    let e = await tx(admin, (q) => hc.getEncounter(q, admin, enc.C.id));
    assert.equal(e.lines[0].why, 'needs the insurer\'s prior approval'); assert.equal(e.patientShare.gross, 1530);
    await tx(admin, (q) => hc.removeLine(q, admin, l.id));
    await tx(admin, (q) => hc.addLine(q, admin, enc.C.id, { serviceId: svc.MRI.id, approvalNo: 'PA-778' }));
    e = await tx(admin, (q) => hc.getEncounter(q, admin, enc.C.id));
    // 10% of 1500 with no cap, and the medicine the Basic plan excludes.
    assert.equal(e.patientShare.gross, 180); assert.equal(e.insurerShare.gross, 1350);
    await tx(admin, (q) => hc.recordClinical(q, admin, enc.C.id, { diagnoses: [{ code: 'M23.2', description: 'Meniscus derangement' }] }));
    const b = await tx(admin, (q) => hc.bill(q, admin, enc.C.id, { cash: 100, card: 80 }));
    assert.equal(b.change, 0); assert.match(b.insurerInvoice.no, /^SI-/);
  });

  it('submits claims in a batch, records a payment and a rejection, and ages what is owed', async () => {
    const drafts = await tx(admin, (q) => hc.listClaims(q, admin, co, { status: 'draft' }));
    assert.equal(drafts.length, 2);
    const kA = await claimOf('A'), kC = await claimOf('C');
    await fails(tx(admin, (q) => hc.recordRemittance(q, admin, kA.id, { date: '2026-04-20', paid: 290 })), /submit claim/);
    await tx(admin, (q) => hc.submitClaims(q, admin, co, { claimIds: [kA.id, kC.id], batchRef: 'DAMAN-0426', date: '2026-04-10' }));
    await fails(tx(admin, (q) => hc.submitClaims(q, admin, co, { claimIds: [kA.id], batchRef: 'X', date: '2026-04-10' })), /already submitted/);
    assert.equal((await tx(admin, (q) => hc.recordRemittance(q, admin, kA.id, { date: '2026-04-25', paid: 290 }))).status, 'paid');
    await fails(tx(admin, (q) => hc.recordRemittance(q, admin, kC.id, { date: '2026-05-01', paid: 1000, rejected: 400, reason: 'x' })), /only 1350.00 is still open/);
    await fails(tx(admin, (q) => hc.recordRemittance(q, admin, kC.id, { date: '2026-05-01', rejected: 10 })), /reason/);
    assert.equal((await tx(admin, (q) => hc.recordRemittance(q, admin, kC.id, { date: '2026-05-01', paid: 1000, reference: 'EFT 5531' }))).status, 'partly_paid');
    const aging = await tx(admin, (q) => hc.claimsAging(q, admin, co, '2026-05-20'));
    assert.equal(aging.payers.length, 1); assert.equal(aging.payers[0].d31_60, 350); assert.equal(aging.totals.total, 350);
    const k = await tx(admin, (q) => hc.recordRemittance(q, admin, kC.id, { date: '2026-05-25', rejected: 350, reason: 'Exceeds the approved MRI tariff' }));
    assert.equal(k.status, 'settled'); assert.equal(k.paid, 1000); assert.equal(k.rejected, 350);
    assert.equal(await balance(['4065']), 350);
    assert.equal(await balance(['1010']), 1290);
    assert.equal((await tx(admin, (q) => hc.claimsAging(q, admin, co, '2026-06-01'))).totals.total, 0);
    // Receivables from patients and the insurer are all settled.
    const open = await tx(admin, (q) => one(q, `SELECT coalesce(sum(l.debit - l.credit), 0)::float AS b FROM fin.journal_lines l JOIN fin.journals j ON j.id = l.journal_id AND j.status = 'posted'
      JOIN fin.accounts a ON a.id = l.account_id WHERE a.code = '1100' AND a.company_id = $1 AND l.party_id = ANY($2)`, [co, [patients, daman]]));
    assert.equal(r2(open.b), 0);
  });

  it('reports the clinic\'s period', async () => {
    const r = await tx(admin, (q) => hc.clinicReport(q, admin, c.id, { from: '2026-04-01', to: '2026-04-30' }));
    assert.equal(r.visits, 3); assert.equal(r.insured, 2);
    assert.equal(r.patient_share, 575 + 200 + 180); assert.equal(r.insurer_share, 290 + 1350);
    assert.deepEqual([r.appointments.booked, r.appointments.no_shows], [3, 1]);
    assert.deepEqual([r.claims.claimed, r.claims.paid, r.claims.rejected], [1640, 1290, 350]);
    assert.equal(r.claims.rejectionPct, r2(350 / 1640 * 100));
    assert.deepEqual(r.topDiagnoses.map((d: any) => d.code).sort(), ['J06.9', 'M23.2']);
    assert.equal(r.byPractitioner[0].name, 'Dr Sami Aziz');
  });
});

describe('Phase 6l over HTTP', () => {
  it('keeps clinical notes to clinical staff and refuses people without clinic permission', async () => {
    const app = buildServer({ db: t.db, platformAdminKey: 'k' });
    const login = async (email: string) => (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant: s.code, email, password: PASSWORD } })).json().token;
    const hd = { authorization: `Bearer ${await login(`admin@${s.code}.test`)}` };
    const full = await app.inject({ method: 'GET', url: `/v1/hc/encounters/${enc.A.id}`, headers: hd });
    assert.equal(full.statusCode, 200); assert.match(full.json().encounter.notes, /azithromycin/);
    await giveRole(t.db, s, s.people.salesRep.userId, 'CLINIC_DESK', { 'hc.frontdesk': {} }, co);
    const desk = { authorization: `Bearer ${await login(`salesrep@${s.code}.test`)}` };
    const e = (await app.inject({ method: 'GET', url: `/v1/hc/encounters/${enc.A.id}`, headers: desk })).json();
    assert.equal(e.encounter.notes, undefined); assert.equal(e.encounter.diagnoses, undefined); assert.equal(e.encounter.hasDiagnosis, true); assert.equal(e.patientShare.gross, 575);
    assert.equal((await app.inject({ method: 'POST', url: `/v1/hc/encounters/${enc.A.id}/clinical`, headers: desk, payload: { notes: 'x' } })).statusCode, 403);
    const reg = await app.inject({ method: 'POST', url: `/v1/hc/companies/${co}/patients`, headers: desk, payload: { name: 'Web Patient', phone: '+971509999999' } });
    assert.equal(reg.statusCode, 201);
    const walk = await app.inject({ method: 'POST', url: `/v1/hc/clinics/${c.id}/encounters`, headers: desk, payload: { patientId: reg.json().id, practitionerId: noor.id, date: '2026-04-03' } });
    assert.equal(walk.statusCode, 201);
    await app.inject({ method: 'POST', url: `/v1/hc/encounters/${walk.json().id}/lines`, headers: desk, payload: { serviceId: svc.CONS.id } });
    const paid = await app.inject({ method: 'POST', url: `/v1/hc/encounters/${walk.json().id}/bill`, headers: desk, payload: { cash: 200 } });
    assert.equal(paid.statusCode, 200); assert.equal(paid.json().patientInvoice.gross, 200);
    assert.equal((await app.inject({ method: 'GET', url: `/v1/hc/companies/${co}/claims`, headers: desk })).statusCode, 403);
    await giveRole(t.db, s, s.people.accountant.userId, 'BOOKS_ONLY', { 'fin.invoice.post': {} }, co);
    const other = { authorization: `Bearer ${await login(`accountant@${s.code}.test`)}` };
    assert.equal((await app.inject({ method: 'GET', url: `/v1/hc/clinics/${c.id}/schedule?date=2026-04-02`, headers: other })).statusCode, 403);
    const bad = await app.inject({ method: 'POST', url: `/v1/hc/clinics/${c.id}/appointments`, headers: hd, payload: { patientId: reg.json().id, practitionerId: noor.id, date: '2026-04-03', startTime: '9am' } });
    assert.equal(bad.statusCode, 400);
    await app.close();
  });
});
