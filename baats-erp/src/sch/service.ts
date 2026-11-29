import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Tx } from '../core/db.ts';
import { authorize } from '../iam/authz.ts';
import { company, nextNumber, post, resolveAccount, roundMoney } from '../fin/ledger.ts';
import { ensureRoleAccount } from '../fin/setup.ts';
import { createInvoice, outstanding, postInvoice, recordPayment, refundCreditNote } from '../fin/documents.ts';

/**
 * Schools. Each term a student is billed one tax invoice for the fees of their grade and the
 * services they take, less the sibling discount and any scholarship:
 *   term bill      Dr 1100 AR | Cr 2310 school fees received in advance | Cr output tax
 *   earning        Dr 2310 | Cr 4070 tuition, 4072 transport, 4074 other school fees, day by day
 *                  over the term (run to any date; each run posts what was earned since the last)
 *   withdrawal     the term is earned to the last day attended and the rest is credited back
 *                  (a credit note against the term's invoice, paid back if the family had paid)
 *   collections    receipts from the family (or the sponsor that pays its fees), applied to the
 *                  oldest bills first
 * The sibling discount follows age: the eldest child enrolled pays in full, the next gets the
 * school's second rate, and so on. A student who joins after a term starts pays for the days left.
 * Invoices and receipts are made in the name of the person who set up the school.
 */

const actingCtx = (s: any): Ctx => ({ tenantId: s.tenant_id, userId: s.acting_user_id });
const iso = (d: Date | string) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const dayNo = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / 86400000);
/** Share of a term up to and including a date (0 before it starts, 1 from its last day). */
const termShare = (t: { start_date: string; end_date: string }, through: string) =>
  through < t.start_date ? 0 : through >= t.end_date ? 1 : (dayNo(through) - dayNo(t.start_date) + 1) / (dayNo(t.end_date) - dayNo(t.start_date) + 1);
const KINDS = ['tuition', 'transport', 'activity', 'books', 'uniform', 'other'] as const;
type Kind = typeof KINDS[number];
const revenueRole = (kind: string) => (kind === 'tuition' ? 'tuition_revenue' : kind === 'transport' ? 'transport_revenue' : 'school_fee_revenue');

async function school(tx: Tx, id: string) {
  const s = await one(tx, 'SELECT * FROM sch.schools WHERE id = $1', [id]);
  if (!s) throw new NotFoundError('school');
  return s;
}
async function yearOf(tx: Tx, id: string) {
  const y = await one(tx, `SELECT y.*, to_char(y.start_date, 'YYYY-MM-DD') AS start_date, to_char(y.end_date, 'YYYY-MM-DD') AS end_date FROM sch.years y WHERE y.id = $1`, [id]);
  if (!y) throw new NotFoundError('academic year');
  return y;
}
async function termOf(tx: Tx, id: string) {
  const t = await one(tx, `SELECT t.*, to_char(t.start_date, 'YYYY-MM-DD') AS start_date, to_char(t.end_date, 'YYYY-MM-DD') AS end_date, to_char(t.due_date, 'YYYY-MM-DD') AS due_date,
      y.school_id, y.code AS year_code FROM sch.terms t JOIN sch.years y ON y.id = t.year_id WHERE t.id = $1`, [id]);
  if (!t) throw new NotFoundError('term');
  return t;
}
async function family(tx: Tx, id: string) {
  const f = await one(tx, 'SELECT * FROM sch.families WHERE id = $1', [id]);
  if (!f) throw new NotFoundError('family');
  return f;
}
async function student(tx: Tx, id: string) {
  const s = await one(tx, `SELECT s.*, to_char(s.birth_date, 'YYYY-MM-DD') AS birth_date, to_char(s.joined_on, 'YYYY-MM-DD') AS joined_on FROM sch.students s WHERE s.id = $1`, [id]);
  if (!s) throw new NotFoundError('student');
  return s;
}
async function taxRate(tx: Tx, companyId: string, code: string) {
  const c = await company(tx, companyId);
  const tc = await one(tx, 'SELECT rate, category FROM fin.tax_codes WHERE country_code = $1 AND code = $2 AND active', [c.country_code, code]);
  if (!tc) throw new ValidationError(`unknown tax code ${code}`);
  if (tc.category === 'reverse_charge') throw new ValidationError('reverse charge is for purchases');
  return Number(tc.rate);
}
async function activeCustomer(tx: Tx, partyId: string, what: string) {
  const p = await one(tx, 'SELECT id, name, status, is_customer FROM mdm.parties WHERE id = $1', [partyId]);
  if (!p?.is_customer || p.status !== 'active') throw new ValidationError(`${what} must be an active customer`);
  return p;
}
const payerOf = (s: any, f: any) => f.payer_party_id ?? s.parents_party_id;

// --- Set-up ---------------------------------------------------------------------------------------
export interface SchoolInput { companyId: string; code: string; name: string; licenceNo?: string; parentsPartyId: string; siblingPcts?: number[]; cashAccount?: string; cardAccount?: string }

export async function createSchool(tx: Tx, ctx: Ctx, input: SchoolInput) {
  await authorize(tx, ctx, 'sch.manage', { unitId: input.companyId });
  // The school's invoices and receipts are made in this person's name, so they must be able to make them.
  await authorize(tx, ctx, 'fin.invoice.post', { unitId: input.companyId, attrs: { amount: 0, kind: 'sales_invoice' } });
  await authorize(tx, ctx, 'fin.payment.post', { unitId: input.companyId, attrs: { amount: 0, kind: 'receipt' } });
  await activeCustomer(tx, input.parentsPartyId, 'the parents account');
  const pcts = input.siblingPcts ?? [0, 10, 15];
  if (!pcts.length || pcts.some((p) => !(p >= 0 && p <= 100))) throw new ValidationError('sibling discounts are percentages from 0 to 100');
  for (const role of ['fees_in_advance', 'tuition_revenue', 'transport_revenue', 'school_fee_revenue', 'card_clearing']) await ensureRoleAccount(tx, input.companyId, role);
  const cash = await resolveAccount(tx, input.companyId, input.cashAccount || 'role:cash');
  const card = await resolveAccount(tx, input.companyId, input.cardAccount || 'role:card_clearing');
  for (const a of [cash, card]) if (a.type !== 'asset' || !a.code.startsWith('10')) throw new ValidationError(`${a.code} is not a cash, bank or card clearing account`);
  if (await one(tx, 'SELECT 1 FROM sch.schools WHERE company_id = $1 AND code = $2', [input.companyId, input.code])) throw new ConflictError(`school ${input.code} already exists`);
  return one(tx, `INSERT INTO sch.schools (tenant_id, company_id, code, name, licence_no, parents_party_id, sibling_pcts, cash_account_id, card_account_id, acting_user_id, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $9) RETURNING *`,
    [input.companyId, input.code, input.name, input.licenceNo ?? null, input.parentsPartyId, pcts, cash.id, card.id, ctx.userId]);
}

export async function listSchools(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'sch.registrar', { unitId: companyId });
  return many(tx, `SELECT s.*, s.sibling_pcts::float8[] AS sibling_pcts, p.name AS parents_party_name,
      (SELECT count(*) FROM sch.students x WHERE x.school_id = s.id AND x.status = 'active')::int AS students
    FROM sch.schools s JOIN mdm.parties p ON p.id = s.parents_party_id WHERE s.company_id = $1 ORDER BY s.code`, [companyId]);
}

/** An academic year with its terms (each with the date its fees are due). */
export async function addYear(tx: Tx, ctx: Ctx, schoolId: string, input: { code: string; startDate: string; endDate: string; terms: Array<{ name: string; startDate: string; endDate: string; dueDate: string }> }) {
  const s = await school(tx, schoolId);
  await authorize(tx, ctx, 'sch.manage', { unitId: s.company_id });
  if (!(input.endDate > input.startDate)) throw new ValidationError('the year ends before it starts');
  if (!input.terms?.length) throw new ValidationError('give the year its terms');
  let prev = '';
  for (const [i, t] of input.terms.entries()) {
    if (t.startDate < input.startDate || t.endDate > input.endDate || t.endDate < t.startDate) throw new ValidationError(`term ${i + 1} must fall inside the year`);
    if (prev && t.startDate <= prev) throw new ValidationError(`term ${i + 1} overlaps the term before it`);
    prev = t.endDate;
  }
  if (await one(tx, 'SELECT 1 FROM sch.years WHERE school_id = $1 AND code = $2', [schoolId, input.code])) throw new ConflictError(`year ${input.code} already exists`);
  if (await one(tx, 'SELECT code FROM sch.years WHERE school_id = $1 AND start_date <= $3 AND end_date >= $2', [schoolId, input.startDate, input.endDate])) throw new ConflictError('the year overlaps another');
  const y = await one(tx, 'INSERT INTO sch.years (tenant_id, school_id, code, start_date, end_date) VALUES (app.tenant(), $1, $2, $3, $4) RETURNING *', [schoolId, input.code, input.startDate, input.endDate]);
  for (const [i, t] of input.terms.entries()) {
    await tx.query('INSERT INTO sch.terms (tenant_id, year_id, no, name, start_date, end_date, due_date) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6)', [y.id, i + 1, t.name, t.startDate, t.endDate, t.dueDate]);
  }
  return yearOf(tx, y.id);
}

/** The school's years with their terms and classes (and how full each class is). */
export async function listYears(tx: Tx, ctx: Ctx, schoolId: string) {
  const s = await school(tx, schoolId);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  const years = await many(tx, `SELECT y.id, y.code, to_char(y.start_date, 'YYYY-MM-DD') AS start_date, to_char(y.end_date, 'YYYY-MM-DD') AS end_date FROM sch.years y WHERE y.school_id = $1 ORDER BY y.start_date DESC`, [schoolId]);
  for (const y of years) {
    y.terms = await many(tx, `SELECT t.id, t.no, t.name, to_char(t.start_date, 'YYYY-MM-DD') AS start_date, to_char(t.end_date, 'YYYY-MM-DD') AS end_date, to_char(t.due_date, 'YYYY-MM-DD') AS due_date,
        (SELECT count(*) FROM sch.term_bills b WHERE b.term_id = t.id)::int AS bills FROM sch.terms t WHERE t.year_id = $1 ORDER BY t.no`, [y.id]);
    y.classes = await many(tx, `SELECT c.*, (SELECT count(*) FROM sch.enrolments e WHERE e.class_id = c.id AND e.status = 'active')::int AS enrolled FROM sch.classes c WHERE c.year_id = $1 ORDER BY c.grade, c.name`, [y.id]);
  }
  return years;
}

export async function addClass(tx: Tx, ctx: Ctx, yearId: string, input: { grade: string; name: string; capacity?: number; teacher?: string }) {
  const y = await yearOf(tx, yearId);
  const s = await school(tx, y.school_id);
  await authorize(tx, ctx, 'sch.manage', { unitId: s.company_id });
  if (await one(tx, 'SELECT 1 FROM sch.classes WHERE year_id = $1 AND name = $2', [yearId, input.name])) throw new ConflictError(`class ${input.name} already exists in ${y.code}`);
  return one(tx, 'INSERT INTO sch.classes (tenant_id, year_id, grade, name, capacity, teacher) VALUES (app.tenant(), $1, $2, $3, $4, $5) RETURNING *',
    [yearId, input.grade.trim().toUpperCase(), input.name, input.capacity ?? 25, input.teacher ?? null]);
}

export async function addFeeItem(tx: Tx, ctx: Ctx, schoolId: string, input: { code: string; name: string; kind: Kind; taxCode: string; siblingDiscount?: boolean; scholarship?: boolean }) {
  const s = await school(tx, schoolId);
  await authorize(tx, ctx, 'sch.manage', { unitId: s.company_id });
  if (!KINDS.includes(input.kind)) throw new ValidationError('unknown kind of fee');
  await taxRate(tx, s.company_id, input.taxCode);
  if (await one(tx, 'SELECT 1 FROM sch.fee_items WHERE school_id = $1 AND code = $2', [schoolId, input.code])) throw new ConflictError(`fee ${input.code} already exists`);
  return one(tx, 'INSERT INTO sch.fee_items (tenant_id, school_id, code, name, kind, tax_code, sibling_discount, scholarship) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7) RETURNING *',
    [schoolId, input.code, input.name, input.kind, input.taxCode, input.siblingDiscount ?? false, input.scholarship ?? false]);
}

export async function listFeeItems(tx: Tx, ctx: Ctx, schoolId: string) {
  const s = await school(tx, schoolId);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  return many(tx, 'SELECT * FROM sch.fee_items WHERE school_id = $1 ORDER BY kind, code', [schoolId]);
}

/** Set what a grade pays each term (replacing the grade's earlier plan for the year). */
export async function setFeePlan(tx: Tx, ctx: Ctx, yearId: string, input: { grade: string; fees: Array<{ feeItemId: string; amount: number }> }) {
  const y = await yearOf(tx, yearId);
  const s = await school(tx, y.school_id);
  await authorize(tx, ctx, 'sch.manage', { unitId: s.company_id });
  const grade = input.grade.trim().toUpperCase();
  if (await one(tx, `SELECT 1 FROM sch.term_bills b JOIN sch.terms t ON t.id = b.term_id JOIN sch.enrolments e ON e.id = b.enrolment_id JOIN sch.classes c ON c.id = e.class_id
      WHERE t.year_id = $1 AND c.grade = $2`, [yearId, grade])) throw new ConflictError(`${grade} has been billed for ${y.code}: its fees can no longer change`);
  await tx.query('DELETE FROM sch.fee_plans WHERE year_id = $1 AND grade = $2', [yearId, grade]);
  for (const f of input.fees ?? []) {
    if (!(f.amount >= 0)) throw new ValidationError('a fee cannot be negative');
    if (!await one(tx, 'SELECT 1 FROM sch.fee_items WHERE id = $1 AND school_id = $2', [f.feeItemId, s.id])) throw new ValidationError('the fee is not one of this school\'s');
    await tx.query('INSERT INTO sch.fee_plans (tenant_id, year_id, grade, fee_item_id, amount) VALUES (app.tenant(), $1, $2, $3, $4)', [yearId, grade, f.feeItemId, f.amount]);
  }
  return feePlan(tx, ctx, yearId);
}

export async function feePlan(tx: Tx, ctx: Ctx, yearId: string) {
  const y = await yearOf(tx, yearId);
  const s = await school(tx, y.school_id);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  return many(tx, `SELECT p.grade, p.fee_item_id, f.code, f.name, f.kind, p.amount::float AS amount FROM sch.fee_plans p JOIN sch.fee_items f ON f.id = p.fee_item_id
    WHERE p.year_id = $1 ORDER BY p.grade, f.kind, f.code`, [yearId]);
}

// --- Families, students and enrolment -------------------------------------------------------------
export async function createFamily(tx: Tx, ctx: Ctx, schoolId: string, input: { name: string; guardian: string; phone?: string; email?: string; payerPartyId?: string }) {
  const s = await school(tx, schoolId);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  if (input.payerPartyId) await activeCustomer(tx, input.payerPartyId, 'the sponsor');
  const code = await nextNumber(tx, s.company_id, 'sch.family', 'FAM', new Date().toISOString().slice(0, 10));
  return one(tx, `INSERT INTO sch.families (tenant_id, school_id, code, name, guardian, phone, email, payer_party_id, created_by) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [schoolId, code, input.name, input.guardian, input.phone ?? null, input.email ?? null, input.payerPartyId ?? null, ctx.userId]);
}

/** Families, with their children and what they owe. */
export async function listFamilies(tx: Tx, ctx: Ctx, schoolId: string, q = '') {
  const s = await school(tx, schoolId);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  const rows = await many(tx, `SELECT f.id, f.code, f.name, f.guardian, f.phone, f.email, f.payer_party_id, p.name AS sponsor,
      (SELECT string_agg(st.name, ', ' ORDER BY st.birth_date) FROM sch.students st WHERE st.family_id = f.id AND st.status = 'active') AS children
    FROM sch.families f LEFT JOIN mdm.parties p ON p.id = f.payer_party_id
    WHERE f.school_id = $1 AND ($2 = '' OR lower(f.name) LIKE '%' || lower($2) || '%' OR f.code ILIKE '%' || $2 || '%' OR f.phone LIKE '%' || $2 || '%'
      OR EXISTS (SELECT 1 FROM sch.students st WHERE st.family_id = f.id AND lower(st.name) LIKE '%' || lower($2) || '%'))
    ORDER BY f.name LIMIT 200`, [schoolId, q.trim()]);
  for (const r of rows) r.balance = await familyOpen(tx, r.id);
  return rows;
}

async function familyBills(tx: Tx, familyId: string) {
  return many(tx, `SELECT b.id, b.invoice_id, i.no AS invoice_no, i.party_id, to_char(i.due_date, 'YYYY-MM-DD') AS due_date, i.gross_total::float AS gross, t.name AS term, y.code AS year,
      st.name AS student, b.net::float AS net, b.sibling_discount::float AS sibling_discount, b.scholarship::float AS scholarship, b.credited::float AS credited, b.status, ci.no AS credit_no, ci.gross_total::float AS credit_gross
    FROM sch.term_bills b JOIN fin.invoices i ON i.id = b.invoice_id JOIN sch.terms t ON t.id = b.term_id JOIN sch.years y ON y.id = t.year_id
    JOIN sch.enrolments e ON e.id = b.enrolment_id JOIN sch.students st ON st.id = e.student_id LEFT JOIN fin.invoices ci ON ci.id = b.credit_id
    WHERE st.family_id = $1 ORDER BY i.due_date, i.no`, [familyId]);
}
async function familyOpen(tx: Tx, familyId: string) {
  let open = 0;
  for (const b of await familyBills(tx, familyId)) open += await outstanding(tx, b.invoice_id);
  return roundMoney(open);
}

export async function updateFamily(tx: Tx, ctx: Ctx, familyId: string, input: { name?: string; guardian?: string; phone?: string; email?: string; payerPartyId?: string | null }) {
  const f = await family(tx, familyId);
  const s = await school(tx, f.school_id);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  if (input.payerPartyId) await activeCustomer(tx, input.payerPartyId, 'the sponsor');
  return one(tx, `UPDATE sch.families SET name = coalesce($2, name), guardian = coalesce($3, guardian), phone = coalesce($4, phone), email = coalesce($5, email),
      payer_party_id = CASE WHEN $6 THEN $7::uuid ELSE payer_party_id END WHERE id = $1 RETURNING *`,
  [familyId, input.name ?? null, input.guardian ?? null, input.phone ?? null, input.email ?? null, input.payerPartyId !== undefined, input.payerPartyId ?? null]);
}

export async function registerStudent(tx: Tx, ctx: Ctx, familyId: string, input: { name: string; birthDate: string; gender?: 'female' | 'male'; joinedOn: string }) {
  const f = await family(tx, familyId);
  const s = await school(tx, f.school_id);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  if (!input.name?.trim()) throw new ValidationError('give the student\'s name');
  if (input.birthDate >= input.joinedOn) throw new ValidationError('the date of birth must be before the date joined');
  const no = await nextNumber(tx, s.company_id, 'sch.student', 'STU', input.joinedOn);
  return one(tx, `INSERT INTO sch.students (tenant_id, school_id, family_id, student_no, name, birth_date, gender, joined_on, created_by) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8)
    RETURNING *, to_char(birth_date, 'YYYY-MM-DD') AS birth_date, to_char(joined_on, 'YYYY-MM-DD') AS joined_on`, [s.id, f.id, no, input.name.trim(), input.birthDate, input.gender ?? null, input.joinedOn, ctx.userId]);
}

/** Enrol a student in a class for its year, with a scholarship if one was given. */
export async function enrol(tx: Tx, ctx: Ctx, studentId: string, input: { classId: string; scholarshipPct?: number; scholarshipReason?: string }) {
  const st = await student(tx, studentId);
  const s = await school(tx, st.school_id);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  if (st.status !== 'active') throw new ConflictError(`${st.name} is ${st.status}`);
  const c = await one(tx, 'SELECT c.*, y.school_id, y.code AS year_code FROM sch.classes c JOIN sch.years y ON y.id = c.year_id WHERE c.id = $1', [input.classId]);
  if (!c || c.school_id !== s.id) throw new ValidationError('the class is not in this school');
  const pct = input.scholarshipPct ?? 0;
  if (!(pct >= 0 && pct <= 100)) throw new ValidationError('a scholarship is a percentage from 0 to 100');
  if (pct > 0 && !input.scholarshipReason?.trim()) throw new ValidationError('give the reason for the scholarship');
  if (await one(tx, 'SELECT 1 FROM sch.enrolments WHERE student_id = $1 AND year_id = $2', [studentId, c.year_id])) throw new ConflictError(`${st.name} is already enrolled for ${c.year_code}`);
  const n = Number((await one(tx, `SELECT count(*) AS n FROM sch.enrolments WHERE class_id = $1 AND status = 'active'`, [c.id])).n);
  if (n >= c.capacity) throw new ConflictError(`${c.name} is full (${c.capacity})`);
  return one(tx, 'INSERT INTO sch.enrolments (tenant_id, student_id, year_id, class_id, scholarship_pct, scholarship_reason) VALUES (app.tenant(), $1, $2, $3, $4, $5) RETURNING *',
    [studentId, c.year_id, c.id, pct, pct > 0 ? input.scholarshipReason!.trim() : null]);
}

/** A service the student takes for the year (transport, an activity), at a price each term. */
export async function addService(tx: Tx, ctx: Ctx, enrolmentId: string, input: { feeItemId: string; amount: number; fromTerm?: number; toTerm?: number; note?: string }) {
  const e = await one(tx, 'SELECT e.*, st.school_id FROM sch.enrolments e JOIN sch.students st ON st.id = e.student_id WHERE e.id = $1', [enrolmentId]);
  if (!e) throw new NotFoundError('enrolment');
  const s = await school(tx, e.school_id);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  const f = await one(tx, 'SELECT * FROM sch.fee_items WHERE id = $1 AND school_id = $2', [input.feeItemId, s.id]);
  if (!f) throw new ValidationError('the fee is not one of this school\'s');
  if (f.kind === 'tuition') throw new ValidationError('tuition comes from the grade\'s fee plan');
  if (!(input.amount >= 0)) throw new ValidationError('a fee cannot be negative');
  const from = input.fromTerm ?? 1;
  if (input.toTerm !== undefined && input.toTerm < from) throw new ValidationError('the last term is before the first');
  return one(tx, 'INSERT INTO sch.services (tenant_id, enrolment_id, fee_item_id, amount, from_term, to_term, note) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6) RETURNING *',
    [enrolmentId, f.id, input.amount, from, input.toTerm ?? null, input.note ?? null]);
}

/** A class: its students, their family and scholarship. */
export async function classList(tx: Tx, ctx: Ctx, classId: string) {
  const c = await one(tx, 'SELECT c.*, y.school_id, y.code AS year_code FROM sch.classes c JOIN sch.years y ON y.id = c.year_id WHERE c.id = $1', [classId]);
  if (!c) throw new NotFoundError('class');
  const s = await school(tx, c.school_id);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  const students = await many(tx, `SELECT st.id, st.student_no, st.name, to_char(st.birth_date, 'YYYY-MM-DD') AS birth_date, st.gender, f.name AS family, f.phone, e.id AS enrolment_id, e.status,
      e.scholarship_pct::float AS scholarship_pct, (SELECT string_agg(fi.name, ', ') FROM sch.services sv JOIN sch.fee_items fi ON fi.id = sv.fee_item_id WHERE sv.enrolment_id = e.id) AS services
    FROM sch.enrolments e JOIN sch.students st ON st.id = e.student_id JOIN sch.families f ON f.id = st.family_id WHERE e.class_id = $1 ORDER BY e.status, st.name`, [classId]);
  return { class: c, students };
}

/** A student's record: family, enrolments with their bills, and attendance this year. */
export async function getStudent(tx: Tx, ctx: Ctx, studentId: string) {
  const st = await student(tx, studentId);
  const s = await school(tx, st.school_id);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  const f = await family(tx, st.family_id);
  const enrolments = await many(tx, `SELECT e.id, e.status, e.scholarship_pct::float AS scholarship_pct, e.scholarship_reason, c.name AS class, c.grade, y.code AS year, y.id AS year_id
    FROM sch.enrolments e JOIN sch.classes c ON c.id = e.class_id JOIN sch.years y ON y.id = e.year_id WHERE e.student_id = $1 ORDER BY y.start_date DESC`, [studentId]);
  for (const e of enrolments) {
    e.services = await many(tx, `SELECT sv.id, fi.code, fi.name, sv.amount::float AS amount, sv.from_term, sv.to_term FROM sch.services sv JOIN sch.fee_items fi ON fi.id = sv.fee_item_id WHERE sv.enrolment_id = $1`, [e.id]);
  }
  const attendance = await one(tx, `SELECT count(*) FILTER (WHERE status = 'present')::int AS present, count(*) FILTER (WHERE status = 'absent')::int AS absent,
      count(*) FILTER (WHERE status = 'late')::int AS late, count(*) FILTER (WHERE status = 'excused')::int AS excused FROM sch.attendance WHERE student_id = $1`, [studentId]);
  return { student: st, family: f, enrolments, attendance };
}

/** Enrol the active students of a class in a class of the next year. */
export async function promote(tx: Tx, ctx: Ctx, fromClassId: string, toClassId: string) {
  const { students } = await classList(tx, ctx, fromClassId);
  const out = { enrolled: 0, skipped: [] as string[] };
  for (const x of students.filter((y) => y.status === 'active')) {
    const st = await student(tx, x.id);
    if (st.status !== 'active') continue;
    const to = await one(tx, 'SELECT year_id FROM sch.classes WHERE id = $1', [toClassId]);
    if (to && await one(tx, 'SELECT 1 FROM sch.enrolments WHERE student_id = $1 AND year_id = $2', [x.id, to.year_id])) { out.skipped.push(x.name); continue; }
    const prev = await one(tx, 'SELECT scholarship_pct, scholarship_reason FROM sch.enrolments WHERE id = $1', [x.enrolment_id]);
    await enrol(tx, ctx, x.id, { classId: toClassId, scholarshipPct: Number(prev.scholarship_pct), scholarshipReason: prev.scholarship_reason ?? undefined });
    out.enrolled++;
  }
  return out;
}

// --- Term billing ---------------------------------------------------------------------------------
/** Sibling rank of each active enrolment in a year: by family, the eldest first. */
async function siblingRanks(tx: Tx, yearId: string) {
  const rows = await many(tx, `SELECT e.id, st.family_id FROM sch.enrolments e JOIN sch.students st ON st.id = e.student_id
    WHERE e.year_id = $1 AND e.status = 'active' ORDER BY st.family_id, st.birth_date, st.student_no`, [yearId]);
  const rank = new Map<string, number>(), seen = new Map<string, number>();
  for (const r of rows) { const n = seen.get(r.family_id) ?? 0; rank.set(r.id, n); seen.set(r.family_id, n + 1); }
  return rank;
}

/** What one enrolment pays for a term, line by line: fee, sibling discount, scholarship, net. */
async function termLines(tx: Tx, s: any, t: any, e: any, rank: number) {
  const st = await student(tx, e.student_id);
  const grade = (await one(tx, 'SELECT grade FROM sch.classes WHERE id = $1', [e.class_id])).grade;
  const fees = [
    ...await many(tx, `SELECT f.*, p.amount::float AS amount FROM sch.fee_plans p JOIN sch.fee_items f ON f.id = p.fee_item_id WHERE p.year_id = $1 AND p.grade = $2 ORDER BY f.kind, f.code`, [t.year_id, grade]),
    ...await many(tx, `SELECT f.*, sv.amount::float AS amount FROM sch.services sv JOIN sch.fee_items f ON f.id = sv.fee_item_id
      WHERE sv.enrolment_id = $1 AND sv.from_term <= $2 AND (sv.to_term IS NULL OR sv.to_term >= $2) ORDER BY f.kind, f.code`, [e.id, t.no]),
  ];
  // Joining after the term started: the days left of it.
  const share = st.joined_on > t.start_date ? 1 - termShare(t, iso(new Date(Date.parse(`${st.joined_on}T00:00:00Z`) - 86400000))) : 1;
  const pcts: number[] = s.sibling_pcts.map(Number);
  const sibPct = pcts[Math.min(rank, pcts.length - 1)];
  return { student: st, grade, share, sibPct, lines: fees.map((f) => {
    const gross = roundMoney(f.amount * share);
    const sibling = f.sibling_discount ? roundMoney(gross * sibPct / 100) : 0;
    const scholarship = f.scholarship ? roundMoney((gross - sibling) * Number(e.scholarship_pct) / 100) : 0;
    return { fee: f, gross, sibling, scholarship, net: roundMoney(gross - sibling - scholarship) };
  }).filter((l) => l.gross > 0) };
}

/**
 * Bill a term: one invoice for every student enrolled in its year who has not been billed for
 * it yet (so it can be run again for students who join later).
 */
export async function billTerm(tx: Tx, ctx: Ctx, termId: string, input: { date: string }) {
  const t = await termOf(tx, termId);
  const s = await school(tx, t.school_id);
  await authorize(tx, ctx, 'sch.fees', { unitId: s.company_id });
  if (input.date > t.end_date) throw new ValidationError('the term is over: bill it on or before its last day');
  const acting = actingCtx(s);
  const advance = await ensureRoleAccount(tx, s.company_id, 'fees_in_advance');
  const ranks = await siblingRanks(tx, t.year_id);
  const todo = await many(tx, `SELECT e.* FROM sch.enrolments e JOIN sch.students st ON st.id = e.student_id
    WHERE e.year_id = $1 AND e.status = 'active' AND st.joined_on <= $3 AND NOT EXISTS (SELECT 1 FROM sch.term_bills b WHERE b.term_id = $2 AND b.enrolment_id = e.id)
    ORDER BY st.student_no`, [t.year_id, t.id, t.end_date]);
  const out = { billed: 0, net: 0, gross: 0, siblingDiscount: 0, scholarship: 0, skipped: [] as string[] };
  for (const e of todo) {
    const x = await termLines(tx, s, t, e, ranks.get(e.id) ?? 0);
    if (!x.lines.length) { out.skipped.push(`${x.student.name}: no fees for grade ${x.grade}`); continue; }
    const f = await family(tx, x.student.family_id);
    const partly = x.share < 1 ? ` (${Math.round(x.share * 100)}% of the term)` : '';
    const draft = await createInvoice(tx, acting, { companyId: s.company_id, kind: 'sales_invoice', partyId: payerOf(s, f), date: input.date, dueDate: t.due_date > input.date ? t.due_date : input.date,
      source: { type: 'sch.term', id: t.id }, notes: `${x.student.name} (${x.student.student_no}), ${f.name}, grade ${x.grade}: ${t.name} ${t.year_code}`,
      lines: x.lines.map((l) => ({ description: `${l.fee.name}, ${t.name} ${t.year_code}${partly}${l.sibling ? `, sibling discount ${x.sibPct}%` : ''}${l.scholarship ? `, scholarship ${Number(e.scholarship_pct)}%` : ''}`,
        quantity: 1, unitPrice: l.gross, discount: roundMoney(l.sibling + l.scholarship), taxCode: l.fee.tax_code, account: advance })) });
    const inv = await postInvoice(tx, acting, draft.id);
    const sib = roundMoney(x.lines.reduce((a, l) => a + l.sibling, 0)), sch = roundMoney(x.lines.reduce((a, l) => a + l.scholarship, 0));
    const from = x.student.joined_on > t.start_date ? x.student.joined_on : t.start_date;
    const bill = await one(tx, `INSERT INTO sch.term_bills (tenant_id, term_id, enrolment_id, invoice_id, from_date, net, sibling_discount, scholarship) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [t.id, e.id, inv.id, from, inv.net_total, sib, sch]);
    for (const l of x.lines) {
      await tx.query(`INSERT INTO sch.bill_lines (tenant_id, term_bill_id, fee_item_id, gross_fee, sibling_discount, scholarship, net) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6)`,
        [bill.id, l.fee.id, l.gross, l.sibling, l.scholarship, l.net]);
    }
    out.billed++; out.net += Number(inv.net_total); out.gross += Number(inv.gross_total); out.siblingDiscount += sib; out.scholarship += sch;
  }
  await tx.query('UPDATE sch.terms SET billed_at = coalesce(billed_at, now()) WHERE id = $1', [t.id]);
  return { ...out, net: roundMoney(out.net), gross: roundMoney(out.gross), siblingDiscount: roundMoney(out.siblingDiscount), scholarship: roundMoney(out.scholarship) };
}

/** Earn bill lines up to a date: one journal, Dr fees received in advance, Cr revenue by kind. */
async function earnLines(tx: Tx, ctx: Ctx, s: any, through: string, lines: any[], memo: string, source: { type: string; id: string }) {
  const byRole = new Map<string, number>();
  const updates: Array<[string, number]> = [];
  for (const l of lines) {
    const t = { start_date: iso(l.start_date), end_date: iso(l.end_date) };
    const left = Number(l.net) - Number(l.credited);
    const target = l.bill_status === 'credited' ? roundMoney(left) : roundMoney(left * termShare(t, through));
    const delta = roundMoney(target - Number(l.earned));
    if (delta <= 0) continue;
    byRole.set(revenueRole(l.kind), roundMoney((byRole.get(revenueRole(l.kind)) ?? 0) + delta));
    updates.push([l.id, target]);
  }
  const total = roundMoney([...byRole.values()].reduce((a, b) => a + b, 0));
  if (total <= 0) return { amount: 0, journal: null };
  const journal = await post(tx, ctx, { companyId: s.company_id, type: 'school', date: through, memo, source,
    lines: [{ account: 'role:fees_in_advance', debit: total }, ...[...byRole.entries()].map(([role, v]) => ({ account: `role:${role}`, credit: v }))] });
  for (const [id, target] of updates) await tx.query('UPDATE sch.bill_lines SET earned = $2 WHERE id = $1', [id, target]);
  return { amount: total, journal, byRole: Object.fromEntries(byRole) };
}
const LINES_SQL = `SELECT l.*, f.kind, b.from_date AS start_date, t.end_date, b.status AS bill_status FROM sch.bill_lines l JOIN sch.fee_items f ON f.id = l.fee_item_id
  JOIN sch.term_bills b ON b.id = l.term_bill_id JOIN sch.terms t ON t.id = b.term_id`;

/** Earn the school's fees up to a date (each term day by day). Running it again for a later date posts what was earned since. */
export async function earnFees(tx: Tx, ctx: Ctx, schoolId: string, input: { through: string }) {
  const s = await school(tx, schoolId);
  await authorize(tx, ctx, 'sch.fees', { unitId: s.company_id });
  const lines = await many(tx, `${LINES_SQL} JOIN sch.years y ON y.id = t.year_id WHERE y.school_id = $1 AND l.earned < l.net - l.credited ORDER BY l.id`, [schoolId]);
  const runId = crypto.randomUUID();
  const r = await earnLines(tx, actingCtx(s), s, input.through, lines, `School fees earned to ${input.through}`, { type: 'sch.earning', id: runId });
  await tx.query('INSERT INTO sch.earning_runs (tenant_id, id, school_id, through, amount, journal_id, created_by) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6)',
    [runId, schoolId, input.through, r.amount, r.journal?.id ?? null, ctx.userId]);
  return { through: input.through, amount: r.amount, journalNo: r.journal?.no ?? null, byRole: r.byRole ?? {} };
}

/**
 * A student leaves: each term billed that runs past the last day is earned to that day and the
 * rest credited back on a credit note. Whatever the family had paid beyond what it now owes is
 * paid back if asked (or stays on its account).
 */
export async function withdraw(tx: Tx, ctx: Ctx, studentId: string, input: { lastDay: string; reason: string; payBack?: { method: 'cash' | 'card' | 'bank'; bankAccount?: string } }) {
  const st = await student(tx, studentId);
  const s = await school(tx, st.school_id);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  await authorize(tx, ctx, 'sch.fees', { unitId: s.company_id });
  if (st.status !== 'active') throw new ConflictError(`${st.name} is ${st.status}`);
  if (!input.reason?.trim()) throw new ValidationError('give the reason for leaving');
  if (input.lastDay < st.joined_on) throw new ValidationError('the last day is before the student joined');
  const acting = actingCtx(s);
  const bills = await many(tx, `SELECT b.*, i.no AS invoice_no, i.party_id, t.name AS term, to_char(t.end_date, 'YYYY-MM-DD') AS end_date FROM sch.term_bills b JOIN sch.enrolments e ON e.id = b.enrolment_id
    JOIN sch.terms t ON t.id = b.term_id JOIN fin.invoices i ON i.id = b.invoice_id WHERE e.student_id = $1 AND b.status = 'billed' AND t.end_date > $2 ORDER BY t.start_date`, [studentId, input.lastDay]);
  const credits = [];
  for (const b of bills) {
    const lines = await many(tx, `${LINES_SQL} WHERE l.term_bill_id = $1 ORDER BY l.id`, [b.id]);
    await earnLines(tx, acting, s, input.lastDay, lines, `Fees earned to ${input.lastDay}, ${st.name} leaving`, { type: 'sch.withdrawal', id: b.id });
    const after = await many(tx, `${LINES_SQL} WHERE l.term_bill_id = $1 ORDER BY l.id`, [b.id]);
    const back = after.map((l) => ({ l, amount: roundMoney(Number(l.net) - Number(l.earned)) })).filter((x) => x.amount > 0);
    if (!back.length) continue;
    const creditLines = [];
    for (const x of back) creditLines.push({ description: `Unused ${b.term}: ${x.l.kind} (${input.lastDay} to ${b.end_date})`, quantity: 1, unitPrice: x.amount,
      taxCode: (await one(tx, 'SELECT tax_code FROM sch.fee_items WHERE id = $1', [x.l.fee_item_id])).tax_code, account: 'role:fees_in_advance' });
    const draft = await createInvoice(tx, acting, { companyId: s.company_id, kind: 'sales_credit', partyId: b.party_id, date: input.lastDay, creditOf: b.invoice_id, source: { type: 'sch.withdrawal', id: b.id },
      notes: `${st.name} left on ${input.lastDay}: ${input.reason}`, lines: creditLines });
    const cn = await postInvoice(tx, acting, draft.id, { refund: true });
    for (const x of back) await tx.query('UPDATE sch.bill_lines SET credited = $2 WHERE id = $1', [x.l.id, x.amount]);
    const credited = roundMoney(back.reduce((a, x) => a + x.amount, 0));
    await tx.query(`UPDATE sch.term_bills SET credited = $2, credit_id = $3, status = 'credited' WHERE id = $1`, [b.id, credited, cn.id]);
    const owed = await outstanding(tx, cn.id);
    let refund = null;
    if (owed > 0.0005 && input.payBack) {
      const acc = input.payBack.method === 'cash' ? s.cash_account_id : input.payBack.method === 'card' ? s.card_account_id : input.payBack.bankAccount;
      if (!acc) throw new ValidationError('say which bank account the refund is paid from');
      refund = await refundCreditNote(tx, acting, { creditId: cn.id, account: acc, amount: owed, date: input.lastDay, reference: `Fees refund, ${st.name}` });
    }
    credits.push({ term: b.term, invoice: b.invoice_no, credit: cn.no, amount: Number(cn.gross_total), paidBack: refund ? owed : 0, onAccount: refund ? 0 : roundMoney(owed) });
  }
  await tx.query(`UPDATE sch.enrolments SET status = 'withdrawn' WHERE student_id = $1 AND status = 'active'`, [studentId]);
  await tx.query(`UPDATE sch.students SET status = 'withdrawn', left_on = $2 WHERE id = $1`, [studentId, input.lastDay]);
  return { student: st.name, lastDay: input.lastDay, credits };
}

// --- Collections ----------------------------------------------------------------------------------
/** Fees paid by a family (or its sponsor): applied to the oldest bills first. */
export async function takePayment(tx: Tx, ctx: Ctx, familyId: string, input: { amount: number; method: 'cash' | 'card' | 'bank'; bankAccount?: string; date: string; reference?: string }) {
  const f = await family(tx, familyId);
  const s = await school(tx, f.school_id);
  await authorize(tx, ctx, 'sch.fees', { unitId: s.company_id });
  const amount = roundMoney(input.amount);
  if (!(amount > 0)) throw new ValidationError('the amount must be positive');
  const payer = payerOf(s, f);
  const open = [];
  for (const b of await familyBills(tx, familyId)) {
    if (b.party_id !== payer) continue;
    const o = await outstanding(tx, b.invoice_id);
    if (o > 0.0005) open.push({ ...b, open: o });
  }
  const owed = roundMoney(open.reduce((a, b) => a + b.open, 0));
  if (amount > owed + 0.0005) throw new ValidationError(`${f.name} owes ${owed.toFixed(2)}`);
  const allocations = [];
  let left = amount;
  for (const b of open) { if (left <= 0) break; const a = roundMoney(Math.min(left, b.open)); allocations.push({ invoiceId: b.invoice_id, amount: a }); left = roundMoney(left - a); }
  const account = input.method === 'cash' ? s.cash_account_id : input.method === 'card' ? s.card_account_id : input.bankAccount;
  if (!account) throw new ValidationError('say which bank account the transfer went to');
  const pay = await recordPayment(tx, actingCtx(s), { companyId: s.company_id, kind: 'receipt', partyId: payer, date: input.date, bankAccount: account, amount,
    reference: input.reference || `School fees, ${f.name} (${f.code})`, allocations });
  return { payment: pay.no, amount, applied: allocations.length, balance: await familyOpen(tx, familyId) };
}

/** A family's statement: each bill, credit and payment, and the balance. */
export async function familyStatement(tx: Tx, ctx: Ctx, familyId: string) {
  const f = await family(tx, familyId);
  const s = await school(tx, f.school_id);
  await authorize(tx, ctx, 'sch.registrar', { unitId: s.company_id });
  const bills = await familyBills(tx, familyId);
  for (const b of bills) b.open = await outstanding(tx, b.invoice_id);
  const ids = bills.map((b) => b.invoice_id);
  const payments = ids.length ? await many(tx, `SELECT p.no, to_char(p.date, 'YYYY-MM-DD') AS date, sum(a.amount)::float AS amount, p.reference FROM fin.allocations a JOIN fin.payments p ON p.id = a.payment_id
    WHERE a.invoice_id = ANY($1) AND p.kind = 'receipt' GROUP BY p.id, p.no, p.date, p.reference ORDER BY p.date, p.no`, [ids]) : [];
  const refunds = ids.length ? await many(tx, `SELECT p.no, to_char(p.date, 'YYYY-MM-DD') AS date, a.amount::float AS amount FROM fin.allocations a JOIN fin.payments p ON p.id = a.payment_id
    JOIN fin.invoices c ON c.id = a.invoice_id WHERE c.credit_of = ANY($1) AND p.kind = 'payment' ORDER BY p.date`, [ids]) : [];
  const children = await many(tx, `SELECT st.id, st.student_no, st.name, to_char(st.birth_date, 'YYYY-MM-DD') AS birth_date, st.status,
      (SELECT c.name FROM sch.enrolments e JOIN sch.classes c ON c.id = e.class_id JOIN sch.years y ON y.id = e.year_id WHERE e.student_id = st.id ORDER BY y.start_date DESC LIMIT 1) AS class
    FROM sch.students st WHERE st.family_id = $1 ORDER BY st.birth_date`, [familyId]);
  const sponsor = f.payer_party_id ? await one(tx, 'SELECT name FROM mdm.parties WHERE id = $1', [f.payer_party_id]) : null;
  return { family: { ...f, sponsor: sponsor?.name ?? null }, children, bills, payments, refunds, balance: roundMoney(bills.reduce((a, b) => a + b.open, 0)) };
}

/** Families with fees overdue on a date, by how long. */
export async function feeDefaulters(tx: Tx, ctx: Ctx, schoolId: string, asOf: string) {
  const s = await school(tx, schoolId);
  await authorize(tx, ctx, 'sch.fees', { unitId: s.company_id });
  const rows = await many(tx, `SELECT f.id AS family_id, f.code, f.name, f.guardian, f.phone, b.invoice_id, to_char(i.due_date, 'YYYY-MM-DD') AS due_date, ($2::date - i.due_date)::int AS days
    FROM sch.term_bills b JOIN fin.invoices i ON i.id = b.invoice_id JOIN sch.enrolments e ON e.id = b.enrolment_id JOIN sch.students st ON st.id = e.student_id
    JOIN sch.families f ON f.id = st.family_id WHERE f.school_id = $1 AND i.due_date < $2 ORDER BY f.name, i.due_date`, [schoolId, asOf]);
  const by = new Map<string, any>();
  for (const r of rows) {
    const o = await outstanding(tx, r.invoice_id);
    if (o <= 0.0005) continue;
    const x = by.get(r.family_id) ?? { familyId: r.family_id, code: r.code, name: r.name, guardian: r.guardian, phone: r.phone, d1_30: 0, d31_60: 0, d61_90: 0, over90: 0, total: 0, oldestDue: r.due_date };
    const k = r.days <= 30 ? 'd1_30' : r.days <= 60 ? 'd31_60' : r.days <= 90 ? 'd61_90' : 'over90';
    x[k] = roundMoney(x[k] + o); x.total = roundMoney(x.total + o);
    by.set(r.family_id, x);
  }
  const families = [...by.values()].sort((a, b) => b.total - a.total);
  return { asOf, families, total: roundMoney(families.reduce((a, f) => a + f.total, 0)) };
}

// --- Attendance -----------------------------------------------------------------------------------
async function classFor(tx: Tx, ctx: Ctx, classId: string) {
  const c = await one(tx, `SELECT c.*, y.school_id, to_char(y.start_date, 'YYYY-MM-DD') AS year_start, to_char(y.end_date, 'YYYY-MM-DD') AS year_end FROM sch.classes c JOIN sch.years y ON y.id = c.year_id WHERE c.id = $1`, [classId]);
  if (!c) throw new NotFoundError('class');
  const s = await school(tx, c.school_id);
  await authorize(tx, ctx, 'sch.teacher', { unitId: s.company_id });
  return c;
}

/** The register for a day: each student of the class and their mark (if taken). */
export async function register(tx: Tx, ctx: Ctx, classId: string, date: string) {
  const c = await classFor(tx, ctx, classId);
  const rows = await many(tx, `SELECT st.id, st.student_no, st.name, a.status, a.note FROM sch.enrolments e JOIN sch.students st ON st.id = e.student_id
    LEFT JOIN sch.attendance a ON a.student_id = st.id AND a.date = $2 WHERE e.class_id = $1 AND e.status = 'active' ORDER BY st.name`, [classId, date]);
  return { class: { id: c.id, name: c.name, grade: c.grade, teacher: c.teacher }, date, students: rows, taken: rows.some((r) => r.status) };
}

export async function markAttendance(tx: Tx, ctx: Ctx, classId: string, input: { date: string; marks: Array<{ studentId: string; status: 'present' | 'absent' | 'late' | 'excused'; note?: string }> }) {
  const c = await classFor(tx, ctx, classId);
  if (input.date < c.year_start || input.date > c.year_end) throw new ValidationError('the date is outside the class\'s school year');
  if (input.date > new Date().toISOString().slice(0, 10)) throw new ValidationError('attendance cannot be taken for a day still to come');
  for (const m of input.marks ?? []) {
    if (!await one(tx, `SELECT 1 FROM sch.enrolments WHERE class_id = $1 AND student_id = $2 AND status = 'active'`, [classId, m.studentId])) throw new ValidationError('a student is not in this class');
    await tx.query(`INSERT INTO sch.attendance (tenant_id, class_id, student_id, date, status, note, recorded_by) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6)
      ON CONFLICT (tenant_id, student_id, date) DO UPDATE SET status = EXCLUDED.status, note = EXCLUDED.note, recorded_by = EXCLUDED.recorded_by, class_id = EXCLUDED.class_id`,
    [classId, m.studentId, input.date, m.status, m.note ?? null, ctx.userId]);
  }
  return register(tx, ctx, classId, input.date);
}

/** Each student's attendance in a class over a period, and the class's rate. */
export async function attendanceReport(tx: Tx, ctx: Ctx, classId: string, input: { from: string; to: string }) {
  const c = await classFor(tx, ctx, classId);
  const rows = await many(tx, `SELECT st.id, st.name, count(a.*) FILTER (WHERE a.status = 'present')::int AS present, count(a.*) FILTER (WHERE a.status = 'late')::int AS late,
      count(a.*) FILTER (WHERE a.status = 'absent')::int AS absent, count(a.*) FILTER (WHERE a.status = 'excused')::int AS excused, count(a.*)::int AS days
    FROM sch.enrolments e JOIN sch.students st ON st.id = e.student_id LEFT JOIN sch.attendance a ON a.student_id = st.id AND a.date BETWEEN $2 AND $3
    WHERE e.class_id = $1 GROUP BY st.id, st.name ORDER BY st.name`, [classId, input.from, input.to]);
  const out = rows.map((r) => ({ ...r, ratePct: r.days ? roundMoney((r.present + r.late) / r.days * 100) : null }));
  const days = out.reduce((a, r) => a + r.days, 0), there = out.reduce((a, r) => a + r.present + r.late, 0);
  return { class: { name: c.name, grade: c.grade }, from: input.from, to: input.to, students: out, ratePct: days ? roundMoney(there / days * 100) : null };
}

// --- Reports --------------------------------------------------------------------------------------
/** A year at the school: enrolment against capacity, fees billed, discounts, collected and owed. */
export async function schoolReport(tx: Tx, ctx: Ctx, yearId: string) {
  const y = await yearOf(tx, yearId);
  const s = await school(tx, y.school_id);
  await authorize(tx, ctx, 'sch.fees', { unitId: s.company_id });
  const classes = await many(tx, `SELECT c.grade, c.name, c.capacity, c.teacher, count(e.*) FILTER (WHERE e.status = 'active')::int AS enrolled, count(e.*) FILTER (WHERE e.status = 'withdrawn')::int AS withdrawn
    FROM sch.classes c LEFT JOIN sch.enrolments e ON e.class_id = c.id WHERE c.year_id = $1 GROUP BY c.id ORDER BY c.grade, c.name`, [yearId]);
  const terms = await many(tx, `SELECT t.id, t.no, t.name, count(b.*)::int AS bills, coalesce(sum(b.net), 0)::float AS net, coalesce(sum(b.sibling_discount), 0)::float AS sibling_discount,
      coalesce(sum(b.scholarship), 0)::float AS scholarship, coalesce(sum(b.credited), 0)::float AS credited, coalesce(sum(i.gross_total), 0)::float AS gross
    FROM sch.terms t LEFT JOIN sch.term_bills b ON b.term_id = t.id LEFT JOIN fin.invoices i ON i.id = b.invoice_id WHERE t.year_id = $1 GROUP BY t.id ORDER BY t.no`, [yearId]);
  for (const t of terms) {
    let open = 0, credits = 0;
    for (const b of await many(tx, 'SELECT invoice_id, credit_id FROM sch.term_bills WHERE term_id = $1', [t.id])) {
      open += await outstanding(tx, b.invoice_id);
      if (b.credit_id) credits += Number((await one(tx, 'SELECT gross_total FROM fin.invoices WHERE id = $1', [b.credit_id])).gross_total);
    }
    t.open = roundMoney(open); t.collected = roundMoney(t.gross - credits - open); t.collectionPct = t.gross - credits > 0 ? roundMoney(t.collected / (t.gross - credits) * 100) : 0;
  }
  const earned = await one(tx, `SELECT coalesce(sum(l.earned), 0)::float AS v FROM sch.bill_lines l JOIN sch.term_bills b ON b.id = l.term_bill_id JOIN sch.terms t ON t.id = b.term_id WHERE t.year_id = $1`, [yearId]);
  const sum = (k: string) => roundMoney(terms.reduce((a, t) => a + t[k], 0));
  return {
    year: { id: y.id, code: y.code, start_date: y.start_date, end_date: y.end_date }, school: { code: s.code, name: s.name }, classes,
    enrolled: classes.reduce((a, c) => a + c.enrolled, 0), capacity: classes.reduce((a, c) => a + c.capacity, 0), terms,
    totals: { net: sum('net'), siblingDiscount: sum('sibling_discount'), scholarship: sum('scholarship'), credited: sum('credited'), gross: sum('gross'), collected: sum('collected'), open: sum('open'), earned: roundMoney(earned.v) },
  };
}
