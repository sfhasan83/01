import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Tx } from '../core/db.ts';
import { authorize, decide } from '../iam/authz.ts';
import { company, nextNumber, post, resolveAccount, roundMoney } from '../fin/ledger.ts';
import { ensureRoleAccount } from '../fin/setup.ts';
import { createInvoice, outstanding, postInvoice, recordPayment } from '../fin/documents.ts';
import { applyMove, issueCost, warehouse } from '../inv/service.ts';

/**
 * Clinics. A visit (encounter) lists the services given from the clinic's price list
 * (prices before tax). Billing splits each line between the patient and the insurer:
 *   insured patient   the plan covers the kinds of service it does not exclude; a service
 *                     needing prior approval is covered only with the insurer's approval number.
 *                     The patient pays the co-payment (a percentage of the covered services
 *                     before tax, up to the plan's cap a visit) and all of what is not covered.
 *   self-pay          the patient pays everything.
 *   patient's share   a tax invoice to the clinic's patients account, paid at the desk in cash
 *                     or by card (with change), so the desk never leaves a balance behind:
 *                     Dr 1100 AR | Cr 4060 medical services, 4062 pharmacy | Cr output tax
 *   insurer's share   a tax invoice to the insurer and a claim, submitted in batches. The
 *                     remittance is a receipt against that invoice; what the insurer rejects
 *                     is written off with a credit note to 4065 claim rejections.
 *   medicines         leave the pharmacy's stock at cost: Dr 5050 | Cr 1300 (journal CLN).
 * Clinical notes, diagnoses and vital signs are kept to people with hc.clinical.
 * Invoices and receipts are made in the name of the person who set up the clinic.
 */

const actingCtx = (c: any): Ctx => ({ tenantId: c.tenant_id, userId: c.acting_user_id });
const iso = (d: Date | string) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const today = () => new Date().toISOString().slice(0, 10);
const KINDS = ['consultation', 'procedure', 'lab', 'imaging', 'drug', 'other'] as const;
type Kind = typeof KINDS[number];

async function clinic(tx: Tx, id: string) {
  const c = await one(tx, 'SELECT * FROM hc.clinics WHERE id = $1', [id]);
  if (!c) throw new NotFoundError('clinic');
  return c;
}
async function encounter(tx: Tx, id: string, lock = false) {
  const e = await one(tx, `SELECT * FROM hc.encounters WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!e) throw new NotFoundError('visit');
  return { ...e, date: iso(e.date) };
}
async function patient(tx: Tx, id: string) {
  const p = await one(tx, 'SELECT * FROM hc.patients WHERE id = $1', [id]);
  if (!p) throw new NotFoundError('patient');
  return p;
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
/** May this person see clinical notes? */
async function isClinical(tx: Tx, ctx: Ctx, companyId: string) {
  return ctx.userId ? (await decide(tx, ctx.userId, 'hc.clinical', { unitId: companyId })).allowed : false;
}
/** Front desk or clinical staff. */
async function authorizeEither(tx: Tx, ctx: Ctx, companyId: string) {
  if (await isClinical(tx, ctx, companyId)) { await authorize(tx, ctx, 'hc.clinical', { unitId: companyId }); return true; }
  await authorize(tx, ctx, 'hc.frontdesk', { unitId: companyId });
  return false;
}
const timeToMin = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const minToTime = (n: number) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;

// --- Set-up ---------------------------------------------------------------------------------------
export interface ClinicInput { companyId: string; code: string; name: string; licenceNo?: string; selfPayPartyId: string; warehouseId?: string; cashAccount?: string; cardAccount?: string }

export async function createClinic(tx: Tx, ctx: Ctx, input: ClinicInput) {
  await authorize(tx, ctx, 'hc.manage', { unitId: input.companyId });
  // The clinic's invoices and receipts are made in this person's name, so they must be able to make them.
  await authorize(tx, ctx, 'fin.invoice.post', { unitId: input.companyId, attrs: { amount: 0, kind: 'sales_invoice' } });
  await authorize(tx, ctx, 'fin.payment.post', { unitId: input.companyId, attrs: { amount: 0, kind: 'receipt' } });
  await activeCustomer(tx, input.selfPayPartyId, 'the patients account');
  if (input.warehouseId) await warehouse(tx, input.companyId, input.warehouseId);
  for (const role of ['medical_revenue', 'pharmacy_revenue', 'claim_rejections', 'card_clearing']) await ensureRoleAccount(tx, input.companyId, role);
  const cash = await resolveAccount(tx, input.companyId, input.cashAccount || 'role:cash');
  const card = await resolveAccount(tx, input.companyId, input.cardAccount || 'role:card_clearing');
  for (const a of [cash, card]) if (a.type !== 'asset' || !a.code.startsWith('10')) throw new ValidationError(`${a.code} is not a cash, bank or card clearing account`);
  if (await one(tx, 'SELECT 1 FROM hc.clinics WHERE company_id = $1 AND code = $2', [input.companyId, input.code])) throw new ConflictError(`clinic ${input.code} already exists`);
  return one(tx, `INSERT INTO hc.clinics (tenant_id, company_id, code, name, licence_no, self_pay_party_id, warehouse_id, cash_account_id, card_account_id, acting_user_id, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $9) RETURNING *`,
    [input.companyId, input.code, input.name, input.licenceNo ?? null, input.selfPayPartyId, input.warehouseId ?? null, cash.id, card.id, ctx.userId]);
}

export async function listClinics(tx: Tx, ctx: Ctx, companyId: string) {
  await authorizeEither(tx, ctx, companyId);
  return many(tx, `SELECT c.*, p.name AS self_pay_name, w.code AS warehouse_code,
      (SELECT count(*) FROM hc.practitioners x WHERE x.clinic_id = c.id AND x.active)::int AS practitioners,
      (SELECT count(*) FROM hc.services x WHERE x.clinic_id = c.id AND x.active)::int AS services
    FROM hc.clinics c JOIN mdm.parties p ON p.id = c.self_pay_party_id LEFT JOIN inv.warehouses w ON w.id = c.warehouse_id WHERE c.company_id = $1 ORDER BY c.code`, [companyId]);
}

export async function addPractitioner(tx: Tx, ctx: Ctx, clinicId: string, input: { name: string; specialty: string; licenceNo?: string; slotMinutes?: number }) {
  const c = await clinic(tx, clinicId);
  await authorize(tx, ctx, 'hc.manage', { unitId: c.company_id });
  return one(tx, 'INSERT INTO hc.practitioners (tenant_id, clinic_id, name, specialty, licence_no, slot_minutes) VALUES (app.tenant(), $1, $2, $3, $4, $5) RETURNING *',
    [clinicId, input.name, input.specialty, input.licenceNo ?? null, input.slotMinutes ?? 15]);
}

export async function listPractitioners(tx: Tx, ctx: Ctx, clinicId: string) {
  const c = await clinic(tx, clinicId);
  await authorizeEither(tx, ctx, c.company_id);
  return many(tx, 'SELECT * FROM hc.practitioners WHERE clinic_id = $1 AND active ORDER BY name', [clinicId]);
}

export interface ServiceInput { code: string; name: string; kind: Kind; price: number; taxCode: string; itemId?: string; needsApproval?: boolean }

export async function addService(tx: Tx, ctx: Ctx, clinicId: string, input: ServiceInput) {
  const c = await clinic(tx, clinicId);
  await authorize(tx, ctx, 'hc.manage', { unitId: c.company_id });
  if (!KINDS.includes(input.kind)) throw new ValidationError('unknown kind of service');
  if (!(input.price >= 0)) throw new ValidationError('the price cannot be negative');
  await taxRate(tx, c.company_id, input.taxCode);
  if (input.kind === 'drug') {
    if (!input.itemId) throw new ValidationError('a medicine must be a stock item');
    if (!c.warehouse_id) throw new ValidationError('give the clinic a pharmacy warehouse before selling medicines');
    const it = await one(tx, 'SELECT id FROM mdm.items WHERE id = $1', [input.itemId]);
    if (!it) throw new ValidationError('unknown item');
  } else if (input.itemId) throw new ValidationError('only medicines come from stock');
  if (await one(tx, 'SELECT 1 FROM hc.services WHERE clinic_id = $1 AND code = $2', [clinicId, input.code])) throw new ConflictError(`service ${input.code} already exists`);
  return one(tx, `INSERT INTO hc.services (tenant_id, clinic_id, code, name, kind, price, tax_code, item_id, needs_approval) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [clinicId, input.code, input.name, input.kind, input.price, input.taxCode, input.itemId ?? null, input.needsApproval ?? false]);
}

export async function listServices(tx: Tx, ctx: Ctx, clinicId: string) {
  const c = await clinic(tx, clinicId);
  await authorizeEither(tx, ctx, c.company_id);
  return many(tx, `SELECT s.*, s.price::float AS price, i.code AS item_code,
      (SELECT st.qty::float FROM inv.stock st WHERE st.item_id = s.item_id AND st.warehouse_id = $2) AS on_hand
    FROM hc.services s LEFT JOIN mdm.items i ON i.id = s.item_id WHERE s.clinic_id = $1 AND s.active ORDER BY s.kind, s.code`, [clinicId, c.warehouse_id]);
}

export interface PlanInput { payerId: string; name: string; copayPct?: number; copayMax?: number | null; excludedKinds?: Kind[] }

export async function createPlan(tx: Tx, ctx: Ctx, companyId: string, input: PlanInput) {
  await authorize(tx, ctx, 'hc.manage', { unitId: companyId });
  await activeCustomer(tx, input.payerId, 'the insurer');
  const pct = input.copayPct ?? 0;
  if (!(pct >= 0 && pct <= 100)) throw new ValidationError('the co-payment is a percentage from 0 to 100');
  if (input.copayMax != null && !(input.copayMax >= 0)) throw new ValidationError('the co-payment cap cannot be negative');
  for (const k of input.excludedKinds ?? []) if (!KINDS.includes(k)) throw new ValidationError(`unknown kind of service ${k}`);
  return one(tx, `INSERT INTO hc.plans (tenant_id, company_id, payer_id, name, copay_pct, copay_max, excluded_kinds) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6) RETURNING *`,
    [companyId, input.payerId, input.name, pct, input.copayMax ?? null, input.excludedKinds ?? []]);
}

export async function listPlans(tx: Tx, ctx: Ctx, companyId: string) {
  await authorizeEither(tx, ctx, companyId);
  return many(tx, `SELECT pl.*, pl.copay_pct::float AS copay_pct, pl.copay_max::float AS copay_max, p.name AS payer_name,
      (SELECT count(*) FROM hc.patients x WHERE x.plan_id = pl.id)::int AS patients
    FROM hc.plans pl JOIN mdm.parties p ON p.id = pl.payer_id WHERE pl.company_id = $1 ORDER BY p.name, pl.name`, [companyId]);
}

// --- Patients -------------------------------------------------------------------------------------
export interface PatientInput {
  name: string; birthDate?: string; gender?: 'female' | 'male' | 'other'; phone?: string; email?: string; nationalId?: string;
  planId?: string | null; policyNo?: string | null; policyExpiry?: string | null; allergies?: string | null;
}

async function checkInsurance(tx: Tx, companyId: string, input: PatientInput) {
  if (!input.planId) return;
  const pl = await one(tx, 'SELECT company_id, active FROM hc.plans WHERE id = $1', [input.planId]);
  if (!pl || pl.company_id !== companyId) throw new ValidationError('unknown insurance plan');
  if (!pl.active) throw new ValidationError('the insurance plan is no longer offered');
  if (!input.policyNo?.trim()) throw new ValidationError('give the insurance card (policy) number');
}

export async function registerPatient(tx: Tx, ctx: Ctx, companyId: string, input: PatientInput) {
  await authorize(tx, ctx, 'hc.frontdesk', { unitId: companyId });
  if (!input.name?.trim()) throw new ValidationError('give the patient\'s name');
  await checkInsurance(tx, companyId, input);
  if (input.nationalId && await one(tx, 'SELECT 1 FROM hc.patients WHERE company_id = $1 AND national_id = $2', [companyId, input.nationalId])) {
    throw new ConflictError(`a patient with ID ${input.nationalId} is already registered`);
  }
  const mrn = await nextNumber(tx, companyId, 'hc.patient', 'MRN', today());
  return one(tx, `INSERT INTO hc.patients (tenant_id, company_id, mrn, name, birth_date, gender, phone, email, national_id, plan_id, policy_no, policy_expiry, allergies, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
    [companyId, mrn, input.name.trim(), input.birthDate ?? null, input.gender ?? null, input.phone ?? null, input.email ?? null, input.nationalId ?? null,
      input.planId ?? null, input.planId ? input.policyNo : null, input.planId ? input.policyExpiry ?? null : null, input.allergies ?? null, ctx.userId]);
}

/** Change contact details or insurance. Fields left out stay as they are. */
export async function updatePatient(tx: Tx, ctx: Ctx, patientId: string, input: Partial<PatientInput>) {
  const p = await patient(tx, patientId);
  await authorize(tx, ctx, 'hc.frontdesk', { unitId: p.company_id });
  const merged: PatientInput = {
    name: input.name ?? p.name, birthDate: input.birthDate ?? (p.birth_date ? iso(p.birth_date) : undefined), gender: input.gender ?? p.gender, phone: input.phone ?? p.phone,
    email: input.email ?? p.email, nationalId: input.nationalId ?? p.national_id, planId: input.planId !== undefined ? input.planId : p.plan_id,
    policyNo: input.policyNo !== undefined ? input.policyNo : p.policy_no, policyExpiry: input.policyExpiry !== undefined ? input.policyExpiry : (p.policy_expiry ? iso(p.policy_expiry) : null),
    allergies: input.allergies !== undefined ? input.allergies : p.allergies,
  };
  await checkInsurance(tx, p.company_id, merged);
  return one(tx, `UPDATE hc.patients SET name = $2, birth_date = $3, gender = $4, phone = $5, email = $6, national_id = $7, plan_id = $8, policy_no = $9, policy_expiry = $10, allergies = $11
    WHERE id = $1 RETURNING *`, [patientId, merged.name, merged.birthDate ?? null, merged.gender ?? null, merged.phone ?? null, merged.email ?? null, merged.nationalId ?? null,
    merged.planId ?? null, merged.planId ? merged.policyNo : null, merged.planId ? merged.policyExpiry ?? null : null, merged.allergies ?? null]);
}

/** Find patients by name, record number, phone or ID. */
export async function findPatients(tx: Tx, ctx: Ctx, companyId: string, q = '') {
  await authorizeEither(tx, ctx, companyId);
  return many(tx, `SELECT p.id, p.mrn, p.name, to_char(p.birth_date, 'YYYY-MM-DD') AS birth_date, p.gender, p.phone, p.national_id, p.policy_no,
      to_char(p.policy_expiry, 'YYYY-MM-DD') AS policy_expiry, p.plan_id, pl.name AS plan_name, pa.name AS payer_name, p.allergies
    FROM hc.patients p LEFT JOIN hc.plans pl ON pl.id = p.plan_id LEFT JOIN mdm.parties pa ON pa.id = pl.payer_id
    WHERE p.company_id = $1 AND ($2 = '' OR lower(p.name) LIKE '%' || lower($2) || '%' OR p.mrn ILIKE '%' || $2 || '%' OR p.phone LIKE '%' || $2 || '%' OR p.national_id = $2)
    ORDER BY p.name LIMIT 100`, [companyId, q.trim()]);
}

/** A patient's record: details, insurance and visits (with diagnoses for clinical staff). */
export async function getPatient(tx: Tx, ctx: Ctx, patientId: string) {
  const p = await patient(tx, patientId);
  const clinical = await authorizeEither(tx, ctx, p.company_id);
  const plan = p.plan_id ? await one(tx, `SELECT pl.id, pl.name, pl.copay_pct::float AS copay_pct, pl.copay_max::float AS copay_max, pl.excluded_kinds, pa.name AS payer_name
    FROM hc.plans pl JOIN mdm.parties pa ON pa.id = pl.payer_id WHERE pl.id = $1`, [p.plan_id]) : null;
  const visits = await many(tx, `SELECT e.id, e.no, to_char(e.date, 'YYYY-MM-DD') AS date, e.status, x.name AS practitioner, c.code AS clinic, e.diagnoses,
      e.patient_share::float AS patient_share, e.insurer_share::float AS insurer_share
    FROM hc.encounters e JOIN hc.practitioners x ON x.id = e.practitioner_id JOIN hc.clinics c ON c.id = e.clinic_id WHERE e.patient_id = $1 ORDER BY e.date DESC, e.no DESC`, [patientId]);
  const appointments = await many(tx, `SELECT a.id, to_char(a.date, 'YYYY-MM-DD') AS date, to_char(a.start_time, 'HH24:MI') AS start_time, a.status, x.name AS practitioner
    FROM hc.appointments a JOIN hc.practitioners x ON x.id = a.practitioner_id WHERE a.patient_id = $1 AND a.date >= current_date - 30 ORDER BY a.date, a.start_time`, [patientId]);
  return {
    patient: { ...p, birth_date: p.birth_date ? iso(p.birth_date) : null, policy_expiry: p.policy_expiry ? iso(p.policy_expiry) : null }, plan, clinical,
    visits: visits.map((v) => (clinical ? v : { ...v, diagnoses: undefined })), appointments,
  };
}

// --- Appointments ---------------------------------------------------------------------------------
export async function bookAppointment(tx: Tx, ctx: Ctx, clinicId: string, input: { patientId: string; practitionerId: string; date: string; startTime: string; minutes?: number; reason?: string }) {
  const c = await clinic(tx, clinicId);
  await authorize(tx, ctx, 'hc.frontdesk', { unitId: c.company_id });
  const p = await patient(tx, input.patientId);
  if (p.company_id !== c.company_id) throw new ValidationError('the patient is registered with another company');
  const dr = await one(tx, 'SELECT * FROM hc.practitioners WHERE id = $1 AND clinic_id = $2 AND active', [input.practitionerId, clinicId]);
  if (!dr) throw new ValidationError('the practitioner does not work at this clinic');
  if (!/^\d{2}:\d{2}$/.test(input.startTime)) throw new ValidationError('give the time as HH:MM');
  const minutes = input.minutes ?? dr.slot_minutes;
  const start = timeToMin(input.startTime), end = start + minutes;
  if (end > 24 * 60) throw new ValidationError('the appointment runs past midnight');
  const clash = await one(tx, `SELECT to_char(a.start_time, 'HH24:MI') AS t, pt.name FROM hc.appointments a JOIN hc.patients pt ON pt.id = a.patient_id
    WHERE a.practitioner_id = $1 AND a.date = $2 AND a.status IN ('booked','arrived')
      AND extract(hour FROM a.start_time) * 60 + extract(minute FROM a.start_time) < $4 AND extract(hour FROM a.start_time) * 60 + extract(minute FROM a.start_time) + a.minutes > $3`,
  [dr.id, input.date, start, end]);
  if (clash) throw new ConflictError(`${dr.name} already sees ${clash.name} at ${clash.t}`);
  const twice = await one(tx, `SELECT to_char(start_time, 'HH24:MI') AS t FROM hc.appointments WHERE patient_id = $1 AND date = $2 AND status IN ('booked','arrived')
      AND extract(hour FROM start_time) * 60 + extract(minute FROM start_time) < $4 AND extract(hour FROM start_time) * 60 + extract(minute FROM start_time) + minutes > $3`,
  [p.id, input.date, start, end]);
  if (twice) throw new ConflictError(`${p.name} already has an appointment at ${twice.t}`);
  return one(tx, `INSERT INTO hc.appointments (tenant_id, clinic_id, patient_id, practitioner_id, date, start_time, minutes, reason, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8) RETURNING *, to_char(start_time, 'HH24:MI') AS start_time`, [clinicId, p.id, dr.id, input.date, input.startTime, minutes, input.reason ?? null, ctx.userId]);
}

/** Cancel an appointment, or mark that the patient did not come. */
export async function setAppointmentStatus(tx: Tx, ctx: Ctx, appointmentId: string, status: 'cancelled' | 'no_show') {
  const a = await one(tx, 'SELECT a.*, c.company_id FROM hc.appointments a JOIN hc.clinics c ON c.id = a.clinic_id WHERE a.id = $1 FOR UPDATE OF a', [appointmentId]);
  if (!a) throw new NotFoundError('appointment');
  await authorize(tx, ctx, 'hc.frontdesk', { unitId: a.company_id });
  if (a.status !== 'booked') throw new ConflictError(`the appointment is ${a.status.replace('_', ' ')}`);
  return one(tx, 'UPDATE hc.appointments SET status = $2 WHERE id = $1 RETURNING *', [appointmentId, status]);
}

/** A day at the clinic: each practitioner's appointments and the free slots between them. */
export async function schedule(tx: Tx, ctx: Ctx, clinicId: string, date: string, hours = { from: '08:00', to: '18:00' }) {
  const c = await clinic(tx, clinicId);
  await authorizeEither(tx, ctx, c.company_id);
  const drs = await many(tx, 'SELECT * FROM hc.practitioners WHERE clinic_id = $1 AND active ORDER BY name', [clinicId]);
  const appts = await many(tx, `SELECT a.id, a.practitioner_id, to_char(a.start_time, 'HH24:MI') AS start_time, a.minutes, a.status, a.reason, p.id AS patient_id, p.name AS patient, p.mrn,
      p.plan_id IS NOT NULL AS insured, e.id AS encounter_id, e.no AS encounter_no, e.status AS encounter_status
    FROM hc.appointments a JOIN hc.patients p ON p.id = a.patient_id LEFT JOIN hc.encounters e ON e.appointment_id = a.id AND e.status <> 'cancelled'
    WHERE a.clinic_id = $1 AND a.date = $2 ORDER BY a.start_time`, [clinicId, date]);
  const walkIns = await many(tx, `SELECT e.id AS encounter_id, e.no AS encounter_no, e.status AS encounter_status, e.practitioner_id, p.id AS patient_id, p.name AS patient, p.mrn
    FROM hc.encounters e JOIN hc.patients p ON p.id = e.patient_id WHERE e.clinic_id = $1 AND e.date = $2 AND e.appointment_id IS NULL AND e.status <> 'cancelled' ORDER BY e.no`, [clinicId, date]);
  const from = timeToMin(hours.from), to = timeToMin(hours.to);
  return drs.map((d) => {
    const mine = appts.filter((a) => a.practitioner_id === d.id);
    const busy = mine.filter((a) => ['booked', 'arrived', 'completed'].includes(a.status)).map((a) => [timeToMin(a.start_time), timeToMin(a.start_time) + a.minutes]);
    const free: string[] = [];
    for (let t = from; t + d.slot_minutes <= to; t += d.slot_minutes) if (!busy.some(([s, e]) => t < e && t + d.slot_minutes > s)) free.push(minToTime(t));
    return { practitioner: d, appointments: mine, walkIns: walkIns.filter((w) => w.practitioner_id === d.id), free };
  });
}

// --- Visits ---------------------------------------------------------------------------------------
async function newEncounter(tx: Tx, ctx: Ctx, c: any, patientId: string, practitionerId: string, date: string, appointmentId: string | null) {
  const no = Number((await one(tx, 'SELECT coalesce(max(no), 0) + 1 AS n FROM hc.encounters WHERE clinic_id = $1', [c.id])).n);
  return one(tx, `INSERT INTO hc.encounters (tenant_id, clinic_id, no, patient_id, practitioner_id, appointment_id, date, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7) RETURNING *`, [c.id, no, patientId, practitionerId, appointmentId, date, ctx.userId]);
}

/** The patient has come for the appointment: the visit opens. */
export async function arrive(tx: Tx, ctx: Ctx, appointmentId: string) {
  const a = await one(tx, 'SELECT * FROM hc.appointments WHERE id = $1 FOR UPDATE', [appointmentId]);
  if (!a) throw new NotFoundError('appointment');
  const c = await clinic(tx, a.clinic_id);
  await authorize(tx, ctx, 'hc.frontdesk', { unitId: c.company_id });
  if (a.status !== 'booked') throw new ConflictError(`the appointment is ${a.status.replace('_', ' ')}`);
  await tx.query(`UPDATE hc.appointments SET status = 'arrived' WHERE id = $1`, [a.id]);
  return newEncounter(tx, ctx, c, a.patient_id, a.practitioner_id, iso(a.date), a.id);
}

/** A walk-in patient: a visit with no appointment. */
export async function openEncounter(tx: Tx, ctx: Ctx, clinicId: string, input: { patientId: string; practitionerId: string; date: string }) {
  const c = await clinic(tx, clinicId);
  await authorize(tx, ctx, 'hc.frontdesk', { unitId: c.company_id });
  const p = await patient(tx, input.patientId);
  if (p.company_id !== c.company_id) throw new ValidationError('the patient is registered with another company');
  if (!await one(tx, 'SELECT 1 FROM hc.practitioners WHERE id = $1 AND clinic_id = $2 AND active', [input.practitionerId, clinicId])) throw new ValidationError('the practitioner does not work at this clinic');
  return newEncounter(tx, ctx, c, p.id, input.practitionerId, input.date, null);
}

/** Clinical staff write the complaint, diagnoses (ICD-10), notes and vital signs. */
export async function recordClinical(tx: Tx, ctx: Ctx, encounterId: string, input: { complaint?: string; diagnoses?: Array<{ code: string; description?: string }>; notes?: string; vitals?: Record<string, number | string> }) {
  const e = await encounter(tx, encounterId, true);
  const c = await clinic(tx, e.clinic_id);
  await authorize(tx, ctx, 'hc.clinical', { unitId: c.company_id });
  if (e.status === 'cancelled') throw new ConflictError('the visit was cancelled');
  if (e.status === 'billed' && input.diagnoses) throw new ConflictError('the visit is billed: its diagnoses went to the insurer with the claim');
  for (const d of input.diagnoses ?? []) if (!/^[A-Z][0-9][0-9A-Z](\.[0-9A-Z]{1,4})?$/.test(d.code ?? '')) throw new ValidationError(`${d.code} is not an ICD-10 code (like J06.9)`);
  return one(tx, `UPDATE hc.encounters SET complaint = coalesce($2, complaint), diagnoses = coalesce($3, diagnoses), notes = coalesce($4, notes), vitals = coalesce($5, vitals)
    WHERE id = $1 RETURNING *`, [encounterId, input.complaint ?? null, input.diagnoses ? JSON.stringify(input.diagnoses) : null, input.notes ?? null, input.vitals ? JSON.stringify(input.vitals) : null]);
}

/** A service given in the visit, from the clinic's price list. */
export async function addLine(tx: Tx, ctx: Ctx, encounterId: string, input: { serviceId: string; qty?: number; approvalNo?: string }) {
  const e = await encounter(tx, encounterId, true);
  const c = await clinic(tx, e.clinic_id);
  if (!(await decide(tx, ctx.userId!, 'hc.clinical', { unitId: c.company_id })).allowed) await authorize(tx, ctx, 'hc.frontdesk', { unitId: c.company_id });
  if (e.status !== 'open') throw new ConflictError(`the visit is ${e.status}`);
  const s = await one(tx, 'SELECT * FROM hc.services WHERE id = $1 AND clinic_id = $2 AND active', [input.serviceId, c.id]);
  if (!s) throw new ValidationError('the service is not on this clinic\'s price list');
  const qty = input.qty ?? 1;
  if (!(qty > 0)) throw new ValidationError('the quantity must be positive');
  return one(tx, `INSERT INTO hc.encounter_lines (tenant_id, encounter_id, service_id, qty, price, approval_no, created_by) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6) RETURNING *`,
    [e.id, s.id, qty, s.price, input.approvalNo?.trim() || null, ctx.userId]);
}

export async function removeLine(tx: Tx, ctx: Ctx, lineId: string) {
  const l = await one(tx, 'SELECT * FROM hc.encounter_lines WHERE id = $1', [lineId]);
  if (!l) throw new NotFoundError('line');
  const e = await encounter(tx, l.encounter_id, true);
  const c = await clinic(tx, e.clinic_id);
  if (!(await decide(tx, ctx.userId!, 'hc.clinical', { unitId: c.company_id })).allowed) await authorize(tx, ctx, 'hc.frontdesk', { unitId: c.company_id });
  if (e.status !== 'open') throw new ConflictError(`the visit is ${e.status}`);
  await tx.query('DELETE FROM hc.encounter_lines WHERE id = $1', [lineId]);
  return { removed: lineId };
}

/** Cancel a visit that was opened by mistake (one already billed cannot be cancelled). */
export async function cancelEncounter(tx: Tx, ctx: Ctx, encounterId: string) {
  const e = await encounter(tx, encounterId, true);
  const c = await clinic(tx, e.clinic_id);
  await authorize(tx, ctx, 'hc.frontdesk', { unitId: c.company_id });
  if (e.status !== 'open') throw new ConflictError(`the visit is ${e.status}`);
  await tx.query('DELETE FROM hc.encounter_lines WHERE encounter_id = $1', [e.id]);
  if (e.appointment_id) await tx.query(`UPDATE hc.appointments SET status = 'booked' WHERE id = $1 AND status = 'arrived'`, [e.appointment_id]);
  return one(tx, `UPDATE hc.encounters SET status = 'cancelled' WHERE id = $1 RETURNING *`, [e.id]);
}

/**
 * How a visit splits between the patient and the insurer. Each line's net (before tax) goes
 * to the patient or the insurer; the patient's co-payment on covered lines is spread over them
 * by their net, the last covered line taking the rounding.
 */
async function split(tx: Tx, e: any, c: any) {
  const p = await patient(tx, e.patient_id);
  const lines = await many(tx, `SELECT l.*, s.code, s.name, s.kind, s.tax_code, s.item_id, s.needs_approval FROM hc.encounter_lines l JOIN hc.services s ON s.id = l.service_id
    WHERE l.encounter_id = $1 ORDER BY l.created_at, l.id`, [e.id]);
  let plan: any = null, noCover = '';
  if (p.plan_id) {
    const pl = await one(tx, 'SELECT pl.*, pa.name AS payer_name, pa.status AS payer_status FROM hc.plans pl JOIN mdm.parties pa ON pa.id = pl.payer_id WHERE pl.id = $1', [p.plan_id]);
    if (!pl.active) noCover = 'the plan is no longer offered';
    else if (pl.payer_status !== 'active') noCover = `${pl.payer_name} is not active`;
    else if (p.policy_expiry && iso(p.policy_expiry) < e.date) noCover = `the insurance expired on ${iso(p.policy_expiry)}`;
    else plan = pl;
  }
  const out: any[] = [];
  for (const l of lines) {
    const net = roundMoney(Number(l.qty) * Number(l.price));
    const rate = await taxRate(tx, c.company_id, l.tax_code);
    let covered = false, why = plan ? '' : (noCover || 'no insurance');
    if (plan) {
      if ((plan.excluded_kinds ?? []).includes(l.kind)) why = `the plan does not cover ${l.kind}`;
      else if (l.needs_approval && !l.approval_no) why = 'needs the insurer\'s prior approval';
      else covered = true;
    }
    out.push({ ...l, savedCovered: l.covered, qty: Number(l.qty), price: Number(l.price), net, rate, covered, why, patientNet: covered ? 0 : net, insurerNet: 0 });
  }
  const cov = out.filter((l) => l.covered);
  const coveredNet = roundMoney(cov.reduce((s, l) => s + l.net, 0));
  let copay = plan ? roundMoney(coveredNet * Number(plan.copay_pct) / 100) : 0;
  if (plan && plan.copay_max !== null) copay = Math.min(copay, Number(plan.copay_max));
  let left = copay;
  cov.forEach((l, i) => {
    const share = i === cov.length - 1 ? roundMoney(left) : roundMoney(coveredNet ? copay * l.net / coveredNet : 0);
    l.patientNet = Math.min(share, l.net); left = roundMoney(left - l.patientNet);
    l.insurerNet = roundMoney(l.net - l.patientNet);
  });
  const sum = (k: 'patientNet' | 'insurerNet') => out.reduce((s, l) => {
    const n = l[k]; return { net: s.net + n, tax: s.tax + roundMoney(n * l.rate / 100) };
  }, { net: 0, tax: 0 });
  const pt = sum('patientNet'), ins = sum('insurerNet');
  return {
    patient: p, plan: plan ? { id: plan.id, name: plan.name, payer_id: plan.payer_id, payer_name: plan.payer_name, copay_pct: Number(plan.copay_pct), copay_max: plan.copay_max === null ? null : Number(plan.copay_max) } : null,
    noCover, lines: out, copay,
    patientShare: { net: roundMoney(pt.net), tax: roundMoney(pt.tax), gross: roundMoney(pt.net + pt.tax) },
    insurerShare: { net: roundMoney(ins.net), tax: roundMoney(ins.tax), gross: roundMoney(ins.net + ins.tax) },
  };
}

/** A visit: the patient, the services and who pays what; clinical notes only for clinical staff. */
export async function getEncounter(tx: Tx, ctx: Ctx, encounterId: string) {
  const e = await encounter(tx, encounterId);
  const c = await clinic(tx, e.clinic_id);
  const clinical = await authorizeEither(tx, ctx, c.company_id);
  const dr = await one(tx, 'SELECT id, name, specialty FROM hc.practitioners WHERE id = $1', [e.practitioner_id]);
  const bill = await split(tx, e, c);
  const pInv = e.patient_invoice_id ? await one(tx, 'SELECT id, no, gross_total::float AS gross FROM fin.invoices WHERE id = $1', [e.patient_invoice_id]) : null;
  const iInv = e.insurer_invoice_id ? await one(tx, 'SELECT id, no, gross_total::float AS gross FROM fin.invoices WHERE id = $1', [e.insurer_invoice_id]) : null;
  const claim = await one(tx, 'SELECT id, no, status, amount::float AS amount, paid::float AS paid, rejected::float AS rejected FROM hc.claims WHERE encounter_id = $1', [e.id]);
  const paidAtDesk = pInv ? await many(tx, `SELECT p.no, p.amount::float AS amount, a.code AS account FROM fin.allocations x JOIN fin.payments p ON p.id = x.payment_id
    JOIN fin.accounts a ON a.id = p.bank_account_id WHERE x.invoice_id = $1 ORDER BY p.no`, [pInv.id]) : [];
  const enc = clinical ? e : { ...e, complaint: undefined, notes: undefined, vitals: undefined, diagnoses: undefined, hasDiagnosis: (e.diagnoses ?? []).length > 0 };
  // Once billed, the split is the one that was billed.
  if (e.status === 'billed') {
    for (const l of bill.lines) { l.covered = l.savedCovered ?? false; l.patientNet = Number(l.patient_net); l.insurerNet = Number(l.insurer_net); }
    const share = (i: any) => (i ? { net: Number(i.net), tax: Number(i.tax), gross: Number(i.gross) } : { net: 0, tax: 0, gross: 0 });
    const full = async (id: string | null) => (id ? one(tx, 'SELECT net_total::float AS net, tax_total::float AS tax, gross_total::float AS gross FROM fin.invoices WHERE id = $1', [id]) : null);
    bill.patientShare = share(await full(e.patient_invoice_id)); bill.insurerShare = share(await full(e.insurer_invoice_id));
  }
  return { encounter: enc, clinic: { id: c.id, code: c.code, name: c.name }, practitioner: dr, clinical, ...bill, patientInvoice: pInv, insurerInvoice: iInv, claim, paidAtDesk };
}

/** Visits of a clinic on a day (or all open ones). */
export async function listEncounters(tx: Tx, ctx: Ctx, clinicId: string, f: { date?: string; status?: string } = {}) {
  const c = await clinic(tx, clinicId);
  await authorizeEither(tx, ctx, c.company_id);
  return many(tx, `SELECT e.id, e.no, to_char(e.date, 'YYYY-MM-DD') AS date, e.status, p.name AS patient, p.mrn, x.name AS practitioner, e.patient_share::float AS patient_share,
      e.insurer_share::float AS insurer_share, (SELECT count(*) FROM hc.encounter_lines l WHERE l.encounter_id = e.id)::int AS lines
    FROM hc.encounters e JOIN hc.patients p ON p.id = e.patient_id JOIN hc.practitioners x ON x.id = e.practitioner_id
    WHERE e.clinic_id = $1 AND ($2::date IS NULL OR e.date = $2) AND ($3::text IS NULL OR e.status = $3) ORDER BY e.date DESC, e.no DESC LIMIT 200`, [clinicId, f.date ?? null, f.status ?? null]);
}

/**
 * Bill the visit: the patient's share is invoiced and paid at the desk (cash and/or card,
 * change given from cash), the insurer's share is invoiced and becomes a draft claim, and
 * medicines leave the pharmacy's stock at cost.
 */
export async function bill(tx: Tx, ctx: Ctx, encounterId: string, input: { cash?: number; card?: number } = {}) {
  const e = await encounter(tx, encounterId, true);
  const c = await clinic(tx, e.clinic_id);
  await authorize(tx, ctx, 'hc.frontdesk', { unitId: c.company_id });
  if (e.status !== 'open') throw new ConflictError(`the visit is ${e.status}`);
  const b = await split(tx, e, c);
  if (!b.lines.length) throw new ValidationError('add the services given before billing');
  if (b.insurerShare.gross > 0 && !(e.diagnoses ?? []).length) throw new ValidationError('the doctor must record a diagnosis first: the insurer needs one for the claim');
  const acting = actingCtx(c), date = e.date, src = { type: 'hc.encounter', id: e.id };
  const accountFor = async (kind: string) => ensureRoleAccount(tx, c.company_id, kind === 'drug' ? 'pharmacy_revenue' : 'medical_revenue');
  const invLines = async (k: 'patientNet' | 'insurerNet', suffix: (l: any) => string) => {
    const out = [];
    for (const l of b.lines) if (l[k] > 0) out.push({ description: `${l.code} ${l.name}${suffix(l)}`, quantity: l.qty, unitPrice: l[k] / l.qty, taxCode: l.tax_code, account: await accountFor(l.kind) });
    return out;
  };
  // The patient's share, paid now.
  let pInv: any = null, cash = 0, card = 0, change = 0;
  if (b.patientShare.gross > 0) {
    const draft = await createInvoice(tx, acting, { companyId: c.company_id, kind: 'sales_invoice', partyId: c.self_pay_party_id, date, dueDate: date, source: src,
      lines: await invLines('patientNet', (l) => (l.covered ? ` (co-payment ${b.plan!.copay_pct}%)` : '')), notes: `Patient ${b.patient.name} (${b.patient.mrn}), visit ${c.code}-${e.no}` });
    pInv = await postInvoice(tx, acting, draft.id);
    const gross = Number(pInv.gross_total);
    card = roundMoney(input.card ?? 0);
    const tendered = roundMoney((input.cash ?? 0) + card);
    if (card > gross + 0.0005) throw new ValidationError(`the card payment is more than the ${gross.toFixed(2)} due`);
    if (tendered + 0.0005 < gross) throw new ValidationError(`the patient pays ${gross.toFixed(2)}; ${tendered.toFixed(2)} was given`);
    change = roundMoney(tendered - gross); cash = roundMoney((input.cash ?? 0) - change);
    if (cash > 0) await recordPayment(tx, acting, { companyId: c.company_id, kind: 'receipt', partyId: c.self_pay_party_id, date, bankAccount: c.cash_account_id, amount: cash,
      reference: `Cash, ${pInv.no}`, allocations: [{ invoiceId: pInv.id, amount: cash }] });
    if (card > 0) await recordPayment(tx, acting, { companyId: c.company_id, kind: 'receipt', partyId: c.self_pay_party_id, date, bankAccount: c.card_account_id, amount: card,
      reference: `Card, ${pInv.no}`, allocations: [{ invoiceId: pInv.id, amount: card }] });
  } else if ((input.cash ?? 0) > 0 || (input.card ?? 0) > 0) throw new ValidationError('the insurer pays the whole visit: take no payment');
  // The insurer's share, claimed.
  let iInv: any = null, claim: any = null;
  if (b.insurerShare.gross > 0) {
    const draft = await createInvoice(tx, acting, { companyId: c.company_id, kind: 'sales_invoice', partyId: b.plan!.payer_id, date, source: src,
      lines: await invLines('insurerNet', (l) => (l.approval_no ? ` (approval ${l.approval_no})` : '')),
      notes: `${b.plan!.name}: ${b.patient.name}, card ${b.patient.policy_no}, visit ${c.code}-${e.no}` });
    iInv = await postInvoice(tx, acting, draft.id);
    const no = await nextNumber(tx, c.company_id, 'hc.claim', 'CLM', date);
    claim = await one(tx, `INSERT INTO hc.claims (tenant_id, company_id, no, encounter_id, payer_id, invoice_id, amount) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6) RETURNING *`,
      [c.company_id, no, e.id, b.plan!.payer_id, iInv.id, iInv.gross_total]);
  }
  // Medicines leave the pharmacy at cost: post first, then record the moves against that journal.
  const drugs = b.lines.filter((l) => l.kind === 'drug' && l.item_id);
  const need = new Map<string, number>();
  for (const l of drugs) need.set(l.item_id, (need.get(l.item_id) ?? 0) + l.qty);
  const cost = new Map<string, number>();
  for (const [itemId, qty] of need) cost.set(itemId, await issueCost(tx, c.warehouse_id, itemId, qty));
  const totalCost = roundMoney([...cost.values()].reduce((a, x) => a + x, 0));
  const j = totalCost > 0 ? await post(tx, acting, { companyId: c.company_id, type: 'clinic', date, memo: `Medicines dispensed, visit ${c.code}-${e.no}`, source: src,
    lines: [{ account: 'role:cogs', debit: totalCost }, { account: 'role:inventory', credit: totalCost }] }) : null;
  for (const [itemId, qty] of need) {
    await applyMove(tx, acting, { companyId: c.company_id, warehouseId: c.warehouse_id, itemId, date, kind: 'delivery', qty: -qty, value: -cost.get(itemId)!, source: src,
      journalId: j?.id ?? null, reason: `Dispensed, visit ${c.code}-${e.no}` });
  }
  for (const l of b.lines) {
    const lc = l.kind === 'drug' && l.item_id ? roundMoney(cost.get(l.item_id)! * l.qty / need.get(l.item_id)!) : 0;
    await tx.query('UPDATE hc.encounter_lines SET covered = $2, patient_net = $3, insurer_net = $4, cost = $5 WHERE id = $1', [l.id, l.covered, l.patientNet, l.insurerNet, lc]);
  }
  await tx.query(`UPDATE hc.encounters SET status = 'billed', plan_id = $2, patient_invoice_id = $3, insurer_invoice_id = $4, patient_share = $5, insurer_share = $6, billed_at = now() WHERE id = $1`,
    [e.id, b.plan?.id ?? null, pInv?.id ?? null, iInv?.id ?? null, pInv ? Number(pInv.gross_total) : 0, iInv ? Number(iInv.gross_total) : 0]);
  if (e.appointment_id) await tx.query(`UPDATE hc.appointments SET status = 'completed' WHERE id = $1`, [e.appointment_id]);
  return { ...(await receipt(tx, ctx, e.id)), cash, card, change, claim };
}

/** The patient's receipt for a billed visit (a tax invoice), with what the insurer was billed. */
export async function receipt(tx: Tx, ctx: Ctx, encounterId: string) {
  const e = await encounter(tx, encounterId);
  const c = await clinic(tx, e.clinic_id);
  await authorizeEither(tx, ctx, c.company_id);
  if (e.status !== 'billed') throw new ConflictError('the visit is not billed yet');
  const co = await one(tx, 'SELECT legal_name, tax_registration_no, base_currency FROM fin.companies WHERE unit_id = $1', [c.company_id]);
  const p = await patient(tx, e.patient_id);
  const dr = await one(tx, 'SELECT name, specialty FROM hc.practitioners WHERE id = $1', [e.practitioner_id]);
  const lines = await many(tx, `SELECT s.code, s.name, s.kind, l.qty::float AS qty, l.price::float AS price, l.covered, l.patient_net::float AS patient_net, l.insurer_net::float AS insurer_net, l.approval_no
    FROM hc.encounter_lines l JOIN hc.services s ON s.id = l.service_id WHERE l.encounter_id = $1 ORDER BY l.created_at, l.id`, [e.id]);
  const inv = (id: string | null) => (id ? one(tx, 'SELECT id, no, net_total::float AS net, tax_total::float AS tax, gross_total::float AS gross FROM fin.invoices WHERE id = $1', [id]) : null);
  const payments = e.patient_invoice_id ? await many(tx, `SELECT p.no, x.amount::float AS amount, CASE WHEN p.bank_account_id = $2 THEN 'card' ELSE 'cash' END AS method
    FROM fin.allocations x JOIN fin.payments p ON p.id = x.payment_id WHERE x.invoice_id = $1 ORDER BY p.no`, [e.patient_invoice_id, c.card_account_id]) : [];
  const plan = e.plan_id ? await one(tx, 'SELECT pl.name, pa.name AS payer_name FROM hc.plans pl JOIN mdm.parties pa ON pa.id = pl.payer_id WHERE pl.id = $1', [e.plan_id]) : null;
  return {
    seller: co.legal_name, seller_tax_no: co.tax_registration_no, currency: co.base_currency, clinic: { code: c.code, name: c.name, licence_no: c.licence_no },
    visit: { id: e.id, no: e.no, date: e.date }, patient: { name: p.name, mrn: p.mrn, policy_no: e.plan_id ? p.policy_no : null }, practitioner: dr, plan, lines,
    patientInvoice: await inv(e.patient_invoice_id), insurerInvoice: await inv(e.insurer_invoice_id), payments,
  };
}

// --- Claims ---------------------------------------------------------------------------------------
export async function listClaims(tx: Tx, ctx: Ctx, companyId: string, f: { status?: string; payerId?: string } = {}) {
  await authorize(tx, ctx, 'hc.claims', { unitId: companyId });
  const rows = await many(tx, `SELECT k.id, k.no, k.status, k.amount::float AS amount, k.paid::float AS paid, k.rejected::float AS rejected, to_char(k.submitted_on, 'YYYY-MM-DD') AS submitted_on,
      k.batch_ref, k.invoice_id, i.no AS invoice_no, to_char(e.date, 'YYYY-MM-DD') AS visit_date, c.code || '-' || e.no AS visit, p.name AS patient, p.mrn, p.policy_no, pa.name AS payer,
      pa.id AS payer_id, e.diagnoses
    FROM hc.claims k JOIN fin.invoices i ON i.id = k.invoice_id JOIN hc.encounters e ON e.id = k.encounter_id JOIN hc.clinics c ON c.id = e.clinic_id
    JOIN hc.patients p ON p.id = e.patient_id JOIN mdm.parties pa ON pa.id = k.payer_id
    WHERE k.company_id = $1 AND ($2::text IS NULL OR k.status = $2) AND ($3::uuid IS NULL OR k.payer_id = $3) ORDER BY k.no DESC LIMIT 500`, [companyId, f.status ?? null, f.payerId ?? null]);
  for (const r of rows) r.open = await outstanding(tx, r.invoice_id);
  return rows;
}

/** Send draft claims to the insurer as one batch. */
export async function submitClaims(tx: Tx, ctx: Ctx, companyId: string, input: { claimIds: string[]; batchRef: string; date: string }) {
  await authorize(tx, ctx, 'hc.claims', { unitId: companyId });
  if (!input.claimIds?.length) throw new ValidationError('choose the claims to submit');
  if (!input.batchRef?.trim()) throw new ValidationError('give the batch reference');
  const out = [];
  for (const id of input.claimIds) {
    const k = await one(tx, 'SELECT k.*, e.date AS visit_date FROM hc.claims k JOIN hc.encounters e ON e.id = k.encounter_id WHERE k.id = $1 FOR UPDATE OF k', [id]);
    if (!k || k.company_id !== companyId) throw new NotFoundError('claim');
    if (k.status !== 'draft') throw new ConflictError(`claim ${k.no} is already ${k.status}`);
    if (input.date < iso(k.visit_date)) throw new ValidationError(`claim ${k.no} cannot be submitted before the visit`);
    out.push(await one(tx, `UPDATE hc.claims SET status = 'submitted', submitted_on = $2, batch_ref = $3 WHERE id = $1 RETURNING *`, [id, input.date, input.batchRef.trim()]));
  }
  return out;
}

/** Split a gross amount over an invoice's tax codes in proportion to their gross, as credit lines. */
async function creditLinesFor(tx: Tx, invoiceId: string, gross: number, account: string, label: string) {
  const groups = await many(tx, `SELECT t.code, t.rate::float AS rate, sum(l.net_amount)::float AS net, sum(l.tax_amount)::float AS tax FROM fin.invoice_lines l
    JOIN fin.tax_codes t ON t.id = l.tax_code_id WHERE l.invoice_id = $1 GROUP BY t.code, t.rate ORDER BY sum(l.net_amount) DESC`, [invoiceId]);
  const total = groups.reduce((s, g) => s + g.net + g.tax, 0);
  const lines = groups.map((g) => ({ code: g.code, rate: g.rate, net: roundMoney(gross * (g.net + g.tax) / total / (1 + g.rate / 100)) }));
  const grossOf = () => roundMoney(lines.reduce((s, l) => s + l.net + roundMoney(l.net * l.rate / 100), 0));
  // Correct the rounding on the largest group so the credit is never more than asked.
  for (let i = 0; i < 4 && grossOf() > gross + 0.0005; i++) lines[0].net = roundMoney(lines[0].net - 0.01);
  return lines.filter((l) => l.net > 0).map((l) => ({ description: `${label} (${l.code})`, quantity: 1, unitPrice: l.net, taxCode: l.code, account }));
}

/**
 * What the insurer paid and rejected on a claim. The payment is a receipt on the insurer's
 * invoice; the rejection is a credit note against it, charged to claim rejections.
 */
export async function recordRemittance(tx: Tx, ctx: Ctx, claimId: string, input: { date: string; paid?: number; rejected?: number; bankAccount?: string; reason?: string; reference?: string }) {
  const k = await one(tx, 'SELECT * FROM hc.claims WHERE id = $1 FOR UPDATE', [claimId]);
  if (!k) throw new NotFoundError('claim');
  await authorize(tx, ctx, 'hc.claims', { unitId: k.company_id });
  if (!['submitted', 'partly_paid'].includes(k.status)) throw new ConflictError(k.status === 'draft' ? `submit claim ${k.no} first` : `claim ${k.no} is ${k.status.replace('_', ' ')}`);
  const paid = roundMoney(input.paid ?? 0), rejected = roundMoney(input.rejected ?? 0);
  if (!(paid >= 0 && rejected >= 0) || paid + rejected <= 0) throw new ValidationError('give what the insurer paid, rejected, or both');
  if (input.date < iso(k.submitted_on)) throw new ValidationError('the remittance cannot be before the claim was submitted');
  const open = await outstanding(tx, k.invoice_id);
  if (paid + rejected > open + 0.0005) throw new ValidationError(`only ${open.toFixed(2)} is still open on claim ${k.no}`);
  if (rejected > 0 && !input.reason?.trim()) throw new ValidationError('give the insurer\'s reason for the rejection');
  const c = await one(tx, 'SELECT c.* FROM hc.clinics c JOIN hc.encounters e ON e.clinic_id = c.id WHERE e.id = $1', [k.encounter_id]);
  const acting = actingCtx(c);
  let payment: any = null, credit: any = null;
  if (paid > 0) {
    payment = await recordPayment(tx, acting, { companyId: k.company_id, kind: 'receipt', partyId: k.payer_id, date: input.date, bankAccount: input.bankAccount || 'role:bank', amount: paid,
      reference: input.reference || `Remittance, claim ${k.no}`, allocations: [{ invoiceId: k.invoice_id, amount: paid }] });
  }
  if (rejected > 0) {
    const account = await ensureRoleAccount(tx, k.company_id, 'claim_rejections');
    const inv = await one(tx, 'SELECT no FROM fin.invoices WHERE id = $1', [k.invoice_id]);
    const draft = await createInvoice(tx, acting, { companyId: k.company_id, kind: 'sales_credit', partyId: k.payer_id, date: input.date, creditOf: k.invoice_id, source: { type: 'hc.claim', id: k.id },
      lines: await creditLinesFor(tx, k.invoice_id, rejected, account, `Rejected on claim ${k.no}`), notes: `Claim ${k.no} (${inv.no}) rejected: ${input.reason}` });
    credit = await postInvoice(tx, acting, draft.id);
  }
  const rejectedAmt = credit ? Number(credit.gross_total) : 0;
  const totPaid = roundMoney(Number(k.paid) + paid), totRejected = roundMoney(Number(k.rejected) + rejectedAmt);
  const left = await outstanding(tx, k.invoice_id);
  const status = left > 0.0005 ? 'partly_paid' : totRejected === 0 ? 'paid' : totPaid === 0 ? 'rejected' : 'settled';
  await tx.query(`INSERT INTO hc.remittances (tenant_id, claim_id, date, paid, rejected, reason, payment_id, credit_id, created_by) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8)`,
    [k.id, input.date, paid, rejectedAmt, input.reason ?? null, payment?.id ?? null, credit?.id ?? null, ctx.userId]);
  return one(tx, `UPDATE hc.claims SET paid = $2, rejected = $3, status = $4 WHERE id = $1 RETURNING *, paid::float AS paid, rejected::float AS rejected`, [k.id, totPaid, totRejected, status]);
}

/** What insurers still owe, by how long ago the claims were submitted. */
export async function claimsAging(tx: Tx, ctx: Ctx, companyId: string, asOf: string) {
  await authorize(tx, ctx, 'hc.claims', { unitId: companyId });
  const rows = await many(tx, `SELECT k.id, k.no, k.invoice_id, k.status, to_char(k.submitted_on, 'YYYY-MM-DD') AS submitted_on, pa.id AS payer_id, pa.name AS payer,
      ($2::date - coalesce(k.submitted_on, e.date))::int AS days
    FROM hc.claims k JOIN hc.encounters e ON e.id = k.encounter_id JOIN mdm.parties pa ON pa.id = k.payer_id
    WHERE k.company_id = $1 AND k.status IN ('draft','submitted','partly_paid') ORDER BY pa.name, k.no`, [companyId, asOf]);
  const byPayer = new Map<string, any>();
  for (const r of rows) {
    const open = await outstanding(tx, r.invoice_id);
    if (open <= 0.0005) continue;
    const p = byPayer.get(r.payer_id) ?? { payer: r.payer, payerId: r.payer_id, notSubmitted: 0, d0_30: 0, d31_60: 0, d61_90: 0, over90: 0, total: 0, claims: 0 };
    const bucket = r.status === 'draft' ? 'notSubmitted' : r.days <= 30 ? 'd0_30' : r.days <= 60 ? 'd31_60' : r.days <= 90 ? 'd61_90' : 'over90';
    p[bucket] = roundMoney(p[bucket] + open); p.total = roundMoney(p.total + open); p.claims++;
    byPayer.set(r.payer_id, p);
  }
  const payers = [...byPayer.values()];
  const tot = (k: string) => roundMoney(payers.reduce((s, p) => s + p[k], 0));
  return { asOf, payers, totals: { notSubmitted: tot('notSubmitted'), d0_30: tot('d0_30'), d31_60: tot('d31_60'), d61_90: tot('d61_90'), over90: tot('over90'), total: tot('total') } };
}

/** The clinic's month: visits, revenue by practitioner and kind, who paid, claims and no-shows. */
export async function clinicReport(tx: Tx, ctx: Ctx, clinicId: string, input: { from: string; to: string }) {
  const c = await clinic(tx, clinicId);
  await authorize(tx, ctx, 'hc.manage', { unitId: c.company_id });
  const visits = await one(tx, `SELECT count(*)::int AS visits, count(DISTINCT patient_id)::int AS patients, count(*) FILTER (WHERE plan_id IS NOT NULL)::int AS insured,
      coalesce(sum(patient_share), 0)::float AS patient_share, coalesce(sum(insurer_share), 0)::float AS insurer_share
    FROM hc.encounters WHERE clinic_id = $1 AND status = 'billed' AND date BETWEEN $2 AND $3`, [clinicId, input.from, input.to]);
  const byPractitioner = await many(tx, `SELECT x.name, x.specialty, count(DISTINCT e.id)::int AS visits, coalesce(sum(l.patient_net + l.insurer_net), 0)::float AS revenue
    FROM hc.practitioners x LEFT JOIN hc.encounters e ON e.practitioner_id = x.id AND e.status = 'billed' AND e.date BETWEEN $2 AND $3
    LEFT JOIN hc.encounter_lines l ON l.encounter_id = e.id WHERE x.clinic_id = $1 GROUP BY x.id, x.name, x.specialty ORDER BY revenue DESC, x.name`, [clinicId, input.from, input.to]);
  const byKind = await many(tx, `SELECT s.kind, count(*)::int AS lines, sum(l.patient_net + l.insurer_net)::float AS revenue, sum(l.cost)::float AS cost
    FROM hc.encounter_lines l JOIN hc.services s ON s.id = l.service_id JOIN hc.encounters e ON e.id = l.encounter_id
    WHERE e.clinic_id = $1 AND e.status = 'billed' AND e.date BETWEEN $2 AND $3 GROUP BY s.kind ORDER BY revenue DESC`, [clinicId, input.from, input.to]);
  const appts = await one(tx, `SELECT count(*)::int AS booked, count(*) FILTER (WHERE status = 'no_show')::int AS no_shows, count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled
    FROM hc.appointments WHERE clinic_id = $1 AND date BETWEEN $2 AND $3`, [clinicId, input.from, input.to]);
  const claims = await one(tx, `SELECT count(*)::int AS claims, coalesce(sum(k.amount), 0)::float AS claimed, coalesce(sum(k.paid), 0)::float AS paid, coalesce(sum(k.rejected), 0)::float AS rejected
    FROM hc.claims k JOIN hc.encounters e ON e.id = k.encounter_id WHERE e.clinic_id = $1 AND e.date BETWEEN $2 AND $3`, [clinicId, input.from, input.to]);
  const diagnoses = await many(tx, `SELECT d->>'code' AS code, max(d->>'description') AS description, count(*)::int AS visits
    FROM hc.encounters e, jsonb_array_elements(e.diagnoses) d WHERE e.clinic_id = $1 AND e.status = 'billed' AND e.date BETWEEN $2 AND $3 GROUP BY d->>'code' ORDER BY visits DESC, code LIMIT 10`,
  [clinicId, input.from, input.to]);
  const decided = claims.paid + claims.rejected;
  return {
    clinic: { code: c.code, name: c.name }, from: input.from, to: input.to, ...visits, byPractitioner, byKind, appointments: { ...appts, noShowPct: appts.booked ? roundMoney(appts.no_shows / appts.booked * 100) : 0 },
    claims: { ...claims, rejectionPct: decided ? roundMoney(claims.rejected / decided * 100) : 0 }, topDiagnoses: diagnoses,
  };
}
