import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { one, type Ctx } from '../src/core/db.ts';
import * as setup from '../src/fin/setup.ts';
import * as sch from '../src/sch/service.ts';
import { buildServer } from '../src/api/server.ts';
import { createTestDb, giveRole, PASSWORD, seedOrg, type Seed, type TestDb } from './helpers.ts';

/**
 * Phase 6m: schools. A year of three terms, a fee plan by grade, a family of three children
 * (sibling discounts by age and a scholarship), a sponsored child who joins a month late,
 * transport and a uniform. Term 1 is billed into fees received in advance and earned day by
 * day; the family pays part; one child leaves owing and one leaves paid up (refunded in cash);
 * by the end of the term fees in advance come back to nil. Attendance, defaulters, promotion.
 */

let t: TestDb;
let s: Seed;
let admin: Ctx;
let co: string, parents: string, sponsor: string, sc: any, y: any, y2: any, g1: any, g5: any, g2: any;
const fee: Record<string, any> = {}, fam: Record<string, any> = {}, kid: Record<string, any> = {};
const tx = <T>(ctx: Ctx, fn: (tx: any) => Promise<T>) => t.db.withTenant(ctx, fn);
const balance = (codes: string[]) => tx(admin, async (q) =>
  Number((await one(q, `SELECT coalesce(sum(l.debit - l.credit), 0) AS b FROM fin.journal_lines l
     JOIN fin.journals j ON j.id = l.journal_id AND j.status = 'posted' JOIN fin.accounts a ON a.id = l.account_id
    WHERE a.company_id = $1 AND a.code = ANY($2)`, [co, codes])).b));
const party = (code: string) => tx(admin, async (q) => (await one(q, `INSERT INTO mdm.parties (tenant_id, code, name, normalized_name, is_customer,
    country_code, currency_code, owner_unit_id, status) VALUES (app.tenant(), $1, $1, lower($1), true, 'AE', 'AED', $2, 'active') RETURNING id`, [code, co])).id as string);
const fails = async (p: Promise<unknown>, re_: RegExp) => { await assert.rejects(p, (e: any) => { assert.match(e.message, re_); return true; }); };
const r2 = (n: number) => Math.round(n * 100) / 100;
const term = (no: number) => y.terms.find((x: any) => x.no === no);

before(async () => {
  t = await createTestDb();
  s = await seedOrg(t.db);
  admin = s.adminCtx;
  co = s.units.uae;
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: co, legalName: 'Acme UAE LLC', openFrom: '2026-01-01' }));
  parents = await party('School parents');
  sponsor = await party('Gulf Petroleum LLC');
});
after(async () => { await t.drop(); });

describe('Phase 6m schools: from enrolment to the end of term', () => {
  it('sets up the school, its year and terms, classes, fees and the fee plan', async () => {
    sc = await tx(admin, (q) => sch.createSchool(q, admin, { companyId: co, code: 'GIS', name: 'Gulf International School', parentsPartyId: parents, siblingPcts: [0, 10, 15] }));
    const terms = [{ name: 'Term 1', startDate: '2026-09-01', endDate: '2026-12-18', dueDate: '2026-09-15' }, { name: 'Term 2', startDate: '2027-01-04', endDate: '2027-03-26', dueDate: '2027-01-15' },
      { name: 'Term 3', startDate: '2027-04-12', endDate: '2027-06-30', dueDate: '2027-04-20' }];
    await fails(tx(admin, (q) => sch.addYear(q, admin, sc.id, { code: 'X', startDate: '2026-09-01', endDate: '2027-06-30', terms: [terms[1], terms[0]] })), /overlaps/);
    y = await tx(admin, (q) => sch.addYear(q, admin, sc.id, { code: '2026-27', startDate: '2026-09-01', endDate: '2027-06-30', terms }));
    y.terms = (await tx(admin, (q) => sch.listYears(q, admin, sc.id)))[0].terms;
    g1 = await tx(admin, (q) => sch.addClass(q, admin, y.id, { grade: 'g1', name: 'G1-A', capacity: 3, teacher: 'Ms Rana' }));
    g5 = await tx(admin, (q) => sch.addClass(q, admin, y.id, { grade: 'G5', name: 'G5-A', teacher: 'Mr Daniel' }));
    assert.equal(g1.grade, 'G1');
    const add = async (input: any) => { fee[input.code] = await tx(admin, (q) => sch.addFeeItem(q, admin, sc.id, input)); };
    await add({ code: 'TUI', name: 'Tuition', kind: 'tuition', taxCode: 'ZR', siblingDiscount: true, scholarship: true });
    await add({ code: 'BUS', name: 'School bus', kind: 'transport', taxCode: 'ZR' });
    await add({ code: 'UNI', name: 'Uniform set', kind: 'uniform', taxCode: 'SR' });
    await tx(admin, (q) => sch.setFeePlan(q, admin, y.id, { grade: 'G1', fees: [{ feeItemId: fee.TUI.id, amount: 10000 }] }));
    const plan = await tx(admin, (q) => sch.setFeePlan(q, admin, y.id, { grade: 'G5', fees: [{ feeItemId: fee.TUI.id, amount: 12000 }] }));
    assert.deepEqual(plan.map((p: any) => [p.grade, p.amount]), [['G1', 10000], ['G5', 12000]]);
  });

  it('registers families and students, enrols them, and stops at a class\'s capacity', async () => {
    fam.K = await tx(admin, (q) => sch.createFamily(q, admin, sc.id, { name: 'Khan family', guardian: 'Imran Khan', phone: '+971501234567' }));
    fam.S = await tx(admin, (q) => sch.createFamily(q, admin, sc.id, { name: 'Smith family', guardian: 'John Smith', payerPartyId: sponsor }));
    const reg = async (key: string, f: string, input: any) => { kid[key] = await tx(admin, (q) => sch.registerStudent(q, admin, fam[f].id, input)); };
    await reg('ali', 'K', { name: 'Ali Khan', birthDate: '2015-03-10', gender: 'male', joinedOn: '2026-09-01' });
    await reg('sara', 'K', { name: 'Sara Khan', birthDate: '2019-06-01', gender: 'female', joinedOn: '2026-09-01' });
    await reg('zain', 'K', { name: 'Zain Khan', birthDate: '2020-02-20', gender: 'male', joinedOn: '2026-09-01' });
    await reg('emma', 'S', { name: 'Emma Smith', birthDate: '2019-08-15', gender: 'female', joinedOn: '2026-10-01' });
    await reg('late', 'S', { name: 'Noah Smith', birthDate: '2019-08-15', gender: 'male', joinedOn: '2026-10-01' });
    assert.match(kid.ali.student_no, /^STU-2026-\d{5}$/);
    const enrol = (k: string, c: any, extra: any = {}) => tx(admin, (q) => sch.enrol(q, admin, kid[k].id, { classId: c.id, ...extra }));
    kid.ali.enr = await enrol('ali', g5);
    kid.sara.enr = await enrol('sara', g1);
    await fails(enrol('zain', g1, { scholarshipPct: 20 }), /reason for the scholarship/);
    kid.zain.enr = await enrol('zain', g1, { scholarshipPct: 20, scholarshipReason: 'Sports scholarship' });
    kid.emma.enr = await enrol('emma', g1);
    await fails(enrol('late', g1), /G1-A is full \(3\)/);
    await fails(enrol('emma', g5), /already enrolled for 2026-27/);
    await tx(admin, (q) => sch.addService(q, admin, kid.ali.enr.id, { feeItemId: fee.BUS.id, amount: 1500, note: 'Route 4, Al Barsha' }));
    await tx(admin, (q) => sch.addService(q, admin, kid.sara.enr.id, { feeItemId: fee.UNI.id, amount: 400, toTerm: 1 }));
    await fails(tx(admin, (q) => sch.addService(q, admin, kid.sara.enr.id, { feeItemId: fee.TUI.id, amount: 1 })), /fee plan/);
    const cl = await tx(admin, (q) => sch.classList(q, admin, g1.id));
    assert.deepEqual(cl.students.map((x: any) => x.name), ['Emma Smith', 'Sara Khan', 'Zain Khan']);
  });

  it('bills term 1: sibling discounts by age, a scholarship, services, and a late joiner for the days left', async () => {
    const r = await tx(admin, (q) => sch.billTerm(q, admin, term(1).id, { date: '2026-09-01' }));
    // Ali 12,000 + bus 1,500; Sara 10,000 less 10% + uniform 400 (+20 VAT); Zain 10,000 less 15% less 20% scholarship = 6,800;
    // Emma (sponsored) joins on 1 October: 79 of the term's 109 days, 7,247.71.
    assert.equal(r.billed, 4);
    assert.equal(r.siblingDiscount, 2500); assert.equal(r.scholarship, 1700);
    assert.equal(r.net, 36947.71); assert.equal(r.gross, 36967.71);
    assert.equal((await tx(admin, (q) => sch.billTerm(q, admin, term(1).id, { date: '2026-09-02' }))).billed, 0);
    assert.equal(await balance(['2310']), -36947.71);
    const st = await tx(admin, (q) => sch.familyStatement(q, admin, fam.S.id));
    assert.equal(st.balance, 7247.71); assert.equal(st.family.sponsor, 'Gulf Petroleum LLC');
    const k = await tx(admin, (q) => sch.familyStatement(q, admin, fam.K.id));
    assert.deepEqual(k.bills.map((b: any) => [b.student, b.gross]), [['Ali Khan', 13500], ['Sara Khan', 9420], ['Zain Khan', 6800]]);
    await fails(tx(admin, (q) => sch.setFeePlan(q, admin, y.id, { grade: 'G1', fees: [] })), /has been billed/);
  });

  it('earns fees day by day over the term, a late joiner from the day they started', async () => {
    const e = await tx(admin, (q) => sch.earnFees(q, admin, sc.id, { through: '2026-09-30' }));
    // 30 of 109 days: Ali 3,302.75 + Sara 2,477.06 + Zain 1,871.56 tuition; bus 412.84; uniform 110.09; Emma nothing yet.
    assert.equal(await balance(['4070']), -7651.37);
    assert.equal(await balance(['4072']), -412.84);
    assert.equal(await balance(['4074']), -110.09);
    assert.equal(e.amount, 8174.3);
    assert.equal((await tx(admin, (q) => sch.earnFees(q, admin, sc.id, { through: '2026-09-30' }))).amount, 0);
  });

  it('takes payments oldest bill first and lists who is overdue', async () => {
    await fails(tx(admin, (q) => sch.takePayment(q, admin, fam.K.id, { amount: 30000, method: 'cash', date: '2026-09-10' })), /owes 29720.00/);
    const p = await tx(admin, (q) => sch.takePayment(q, admin, fam.K.id, { amount: 20000, method: 'cash', date: '2026-09-10' }));
    assert.equal(p.balance, 9720); assert.equal(p.applied, 2);
    const d = await tx(admin, (q) => sch.feeDefaulters(q, admin, sc.id, '2026-10-20'));
    assert.deepEqual(d.families.map((f: any) => [f.name, f.d31_60]), [['Khan family', 9720], ['Smith family', 7247.71]]);
    assert.equal(d.total, 16967.71);
  });

  it('withdraws a child who still owes (credited) and one who had paid (refunded in cash)', async () => {
    await fails(tx(admin, (q) => sch.withdraw(q, admin, kid.zain.id, { lastDay: '2026-10-31', reason: '' })), /reason for leaving/);
    const z = await tx(admin, (q) => sch.withdraw(q, admin, kid.zain.id, { lastDay: '2026-10-31', reason: 'Moving to Abu Dhabi' }));
    // 61 of 109 days earned (3,805.50); 2,994.50 credited against the unpaid bill.
    assert.equal(z.credits[0].amount, 2994.5); assert.equal(z.credits[0].paidBack, 0); assert.equal(z.credits[0].onAccount, 0);
    const a = await tx(admin, (q) => sch.withdraw(q, admin, kid.ali.id, { lastDay: '2026-11-27', reason: 'Relocating abroad', payBack: { method: 'cash' } }));
    // 88 of 109 days: 9,688.07 tuition and 1,211.01 bus earned; 2,600.92 paid back in cash.
    assert.equal(a.credits[0].amount, 2600.92); assert.equal(a.credits[0].paidBack, 2600.92);
    assert.equal(await balance(['1000']), r2(20000 - 2600.92));
    assert.equal((await tx(admin, (q) => sch.familyStatement(q, admin, fam.K.id))).balance, r2(9720 - 2994.5));
    await fails(tx(admin, (q) => sch.withdraw(q, admin, kid.ali.id, { lastDay: '2026-11-28', reason: 'x' })), /withdrawn/);
  });

  it('earns the rest of the term, leaving nothing in fees received in advance', async () => {
    await tx(admin, (q) => sch.earnFees(q, admin, sc.id, { through: '2026-12-18' }));
    assert.equal(await balance(['2310']), 0);
    assert.equal(r2(-(await balance(['4070', '4072', '4074']))), r2(36947.71 - 2994.5 - 2600.92));
    const rep = await tx(admin, (q) => sch.schoolReport(q, admin, y.id));
    assert.equal(rep.enrolled, 2);
    assert.deepEqual([rep.totals.net, rep.totals.siblingDiscount, rep.totals.scholarship, rep.totals.credited, rep.totals.earned], [36947.71, 2500, 1700, 5595.42, 31352.29]);
    assert.equal(rep.terms[0].open, r2(6725.5 + 7247.71));
    const tb = await tx(admin, (q) => one(q, `SELECT sum(l.debit)::float AS d, sum(l.credit)::float AS c FROM fin.journal_lines l JOIN fin.journals j ON j.id = l.journal_id
      JOIN fin.accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND j.status = 'posted'`, [co]));
    assert.equal(r2(tb.d), r2(tb.c));
  });

  it('takes attendance and reports each student\'s rate', async () => {
    await tx(admin, (q) => sch.markAttendance(q, admin, g1.id, { date: '2026-11-02', marks: [{ studentId: kid.sara.id, status: 'present' }, { studentId: kid.emma.id, status: 'late' }] }));
    const reg = await tx(admin, (q) => sch.markAttendance(q, admin, g1.id, { date: '2026-11-03', marks: [{ studentId: kid.sara.id, status: 'absent', note: 'Fever' }, { studentId: kid.emma.id, status: 'present' }] }));
    assert.equal(reg.taken, true);
    await fails(tx(admin, (q) => sch.markAttendance(q, admin, g1.id, { date: '2026-11-03', marks: [{ studentId: kid.zain.id, status: 'present' }] })), /not in this class/);
    await fails(tx(admin, (q) => sch.markAttendance(q, admin, g1.id, { date: '2027-06-01', marks: [{ studentId: kid.sara.id, status: 'present' }] })), /still to come/);
    const r = await tx(admin, (q) => sch.attendanceReport(q, admin, g1.id, { from: '2026-11-01', to: '2026-11-30' }));
    assert.deepEqual(r.students.filter((x: any) => x.days).map((x: any) => [x.name, x.ratePct]), [['Emma Smith', 100], ['Sara Khan', 50]]);
    assert.equal(r.ratePct, 75);
  });

  it('promotes a class into the next year', async () => {
    y2 = await tx(admin, (q) => sch.addYear(q, admin, sc.id, { code: '2027-28', startDate: '2027-09-01', endDate: '2028-06-30', terms: [{ name: 'Term 1', startDate: '2027-09-01', endDate: '2027-12-17', dueDate: '2027-09-15' }] }));
    g2 = await tx(admin, (q) => sch.addClass(q, admin, y2.id, { grade: 'G2', name: 'G2-A' }));
    assert.equal((await tx(admin, (q) => sch.promote(q, admin, g1.id, g2.id))).enrolled, 2);
    assert.deepEqual((await tx(admin, (q) => sch.promote(q, admin, g1.id, g2.id))).skipped.sort(), ['Emma Smith', 'Sara Khan']);
  });
});

describe('Phase 6m over HTTP', () => {
  it('lets a teacher take the register but not bill, and refuses people without school permission', async () => {
    const app = buildServer({ db: t.db, platformAdminKey: 'k' });
    const login = async (email: string) => (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant: s.code, email, password: PASSWORD } })).json().token;
    const hd = { authorization: `Bearer ${await login(`admin@${s.code}.test`)}` };
    const fams = await app.inject({ method: 'GET', url: `/v1/sch/schools/${sc.id}/families?q=khan`, headers: hd });
    assert.equal(fams.statusCode, 200); assert.equal(fams.json()[0].balance, 6725.5);
    await giveRole(t.db, s, s.people.salesRep.userId, 'SCHOOL_TEACHER', { 'sch.teacher': {} }, co);
    const teacher = { authorization: `Bearer ${await login(`salesrep@${s.code}.test`)}` };
    const reg = await app.inject({ method: 'GET', url: `/v1/sch/classes/${g1.id}/register?date=2026-11-02`, headers: teacher });
    assert.equal(reg.statusCode, 200); assert.equal(reg.json().students.length, 2);
    const mark = await app.inject({ method: 'POST', url: `/v1/sch/classes/${g1.id}/attendance`, headers: teacher, payload: { date: '2026-11-04', marks: [{ studentId: kid.sara.id, status: 'present' }] } });
    assert.equal(mark.statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: `/v1/sch/terms/${term(2).id}/bill`, headers: teacher, payload: { date: '2027-01-04' } })).statusCode, 403);
    const bad = await app.inject({ method: 'POST', url: `/v1/sch/families/${fam.K.id}/payments`, headers: hd, payload: { amount: 100, method: 'cheque', date: '2026-11-01' } });
    assert.equal(bad.statusCode, 400);
    await giveRole(t.db, s, s.people.accountant.userId, 'BOOKS_ONLY', { 'fin.invoice.post': {} }, co);
    const other = { authorization: `Bearer ${await login(`accountant@${s.code}.test`)}` };
    assert.equal((await app.inject({ method: 'GET', url: `/v1/sch/schools/${sc.id}/families`, headers: other })).statusCode, 403);
    await app.close();
  });
});
