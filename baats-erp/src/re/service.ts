import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Tx } from '../core/db.ts';
import { authorize } from '../iam/authz.ts';
import { company, nextNumber, post, resolveAccount, roundMoney, type PostingLine } from '../fin/ledger.ts';
import { ensureRoleAccount } from '../fin/setup.ts';
import { allocateAdvance, createInvoice, outstanding, postInvoice, recordPayment } from '../fin/documents.ts';
import { bankAccount } from '../con/service.ts';

/**
 * Property leasing. A property has units; a tenancy contract lets one unit to
 * a tenant (a customer) for whole months, paid in 1 to 12 instalments, usually
 * by post-dated cheques handed over when the contract is signed:
 *   cheque received    Dr 1050 PDC received | Cr 1100 AR (tenant, on account)
 *   cheque deposited   Dr bank | Cr 1050 (only on or after its date)
 *   rent invoiced      Dr 1100 AR | Cr 2300 deferred revenue | Cr output tax  (each instalment on its due date,
 *                      settled from that instalment's cheque)
 *   rent earned        Dr 2300 | Cr 4030 rental income, month by month, by the days let in the month
 *   cheque bounced     Dr 1050 | Cr bank, then the tenant is billed again for it (Dr 1100 | Cr 1050)
 *   deposit            Dr bank | Cr 2320 tenant deposits; refunded (or partly kept as other income) at the end.
 * Ending a tenancy early stops the instalments not yet due, hands back their
 * cheques, and earns what was invoiced to the end of the term (kept by the
 * landlord, as most tenancy contracts provide); a refund is a credit note in Finance.
 */

const iso = (d: Date | string) => (typeof d === 'string' ? d : d.toISOString().slice(0, 10));
const dayMs = 86_400_000;
const days = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / dayMs) + 1;
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * dayMs).toISOString().slice(0, 10);
function addMonths(date: string, months: number) {
  const d = new Date(`${date}T00:00:00Z`); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}
/** Whole months from start to end (inclusive), or null when the term is not whole months. */
function termMonths(start: string, end: string): number | null {
  for (let n = 1; n <= 120; n++) { const e = addDays(addMonths(start, n), -1); if (e === end) return n; if (e > end) return null; }
  return null;
}
const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
const monthEnd = (d: string) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).toISOString().slice(0, 10);

async function lease(tx: Tx, id: string, lock = false) {
  const l = await one(tx, `SELECT * FROM re.leases WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!l) throw new NotFoundError('tenancy contract');
  return l;
}

// --- Properties and units -------------------------------------------------------------------
export interface UnitInput { code: string; unitType: string; areaSqm?: number; bedrooms?: number; marketRent?: number }
const UNIT_TYPES = ['apartment', 'villa', 'office', 'shop', 'warehouse', 'parking', 'other'];

export async function createProperty(tx: Tx, ctx: Ctx, input: { companyId: string; code: string; name: string; address?: string; city?: string; plotNo?: string; units?: UnitInput[] }) {
  await authorize(tx, ctx, 're.manage', { unitId: input.companyId });
  await company(tx, input.companyId);
  if (await one(tx, 'SELECT 1 FROM re.properties WHERE company_id = $1 AND code = $2', [input.companyId, input.code])) throw new ConflictError(`property ${input.code} already exists`);
  const p = await one(tx, `INSERT INTO re.properties (tenant_id, company_id, code, name, address, city, plot_no, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7) RETURNING *`, [input.companyId, input.code, input.name, input.address ?? null, input.city ?? null, input.plotNo ?? null, ctx.userId]);
  for (const u of input.units ?? []) await insertUnit(tx, p.id, u);
  return p;
}

async function insertUnit(tx: Tx, propertyId: string, u: UnitInput) {
  if (!u.code?.trim()) throw new ValidationError('a unit needs its number');
  if (!UNIT_TYPES.includes(u.unitType)) throw new ValidationError(`unit type is one of ${UNIT_TYPES.join(', ')}`);
  if (await one(tx, 'SELECT 1 FROM re.units WHERE property_id = $1 AND code = $2', [propertyId, u.code.trim()])) throw new ConflictError(`unit ${u.code} already exists in this property`);
  return one(tx, `INSERT INTO re.units (tenant_id, property_id, code, unit_type, area_sqm, bedrooms, market_rent) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6) RETURNING *`,
    [propertyId, u.code.trim(), u.unitType, u.areaSqm ?? null, u.bedrooms ?? null, roundMoney(u.marketRent ?? 0)]);
}

export async function addUnit(tx: Tx, ctx: Ctx, propertyId: string, u: UnitInput) {
  const p = await one(tx, 'SELECT company_id FROM re.properties WHERE id = $1', [propertyId]);
  if (!p) throw new NotFoundError('property');
  await authorize(tx, ctx, 're.manage', { unitId: p.company_id });
  return insertUnit(tx, propertyId, u);
}

export async function updateUnit(tx: Tx, ctx: Ctx, unitId: string, patch: { marketRent?: number; active?: boolean }) {
  const u = await one(tx, 'SELECT u.*, p.company_id FROM re.units u JOIN re.properties p ON p.id = u.property_id WHERE u.id = $1', [unitId]);
  if (!u) throw new NotFoundError('unit');
  await authorize(tx, ctx, 're.manage', { unitId: u.company_id });
  return one(tx, 'UPDATE re.units SET market_rent = coalesce($2, market_rent), active = coalesce($3, active) WHERE id = $1 RETURNING *',
    [unitId, patch.marketRent === undefined ? null : roundMoney(patch.marketRent), patch.active ?? null]);
}

export async function listProperties(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 're.manage', { unitId: companyId });
  const props = await many(tx, 'SELECT * FROM re.properties WHERE company_id = $1 ORDER BY code', [companyId]);
  const units = await many(tx, `SELECT u.*, l.id AS lease_id, l.no AS lease_no, l.end_date, l.annual_rent, c.name AS tenant_name
      FROM re.units u JOIN re.properties p ON p.id = u.property_id
      LEFT JOIN re.leases l ON l.unit_id = u.id AND l.status = 'active'
      LEFT JOIN mdm.parties c ON c.id = l.customer_id
     WHERE p.company_id = $1 ORDER BY u.code`, [companyId]);
  return props.map((p) => ({ ...p, units: units.filter((u) => u.property_id === p.id) }));
}

// --- Tenancy contracts ----------------------------------------------------------------------
export interface LeaseInput {
  companyId: string; unitId: string; customerId: string; startDate: string; endDate: string; annualRent: number;
  installments: number; taxCode: string; deposit?: number; registrationNo?: string; notes?: string;
}

async function checkFree(tx: Tx, unitId: string, start: string, end: string, except?: string) {
  const clash = await one(tx, `SELECT no, start_date, end_date FROM re.leases WHERE unit_id = $1 AND status IN ('draft','active') AND id <> coalesce($4::uuid, '00000000-0000-0000-0000-000000000000')
      AND start_date <= $3 AND end_date >= $2 LIMIT 1`, [unitId, start, end, except ?? null]);
  if (clash) throw new ConflictError(`the unit is let under ${clash.no} from ${iso(clash.start_date)} to ${iso(clash.end_date)}`);
}

export async function createLease(tx: Tx, ctx: Ctx, input: LeaseInput & { renewedFrom?: string }) {
  await authorize(tx, ctx, 're.manage', { unitId: input.companyId });
  const c = await company(tx, input.companyId);
  const u = await one(tx, 'SELECT u.*, p.company_id FROM re.units u JOIN re.properties p ON p.id = u.property_id WHERE u.id = $1', [input.unitId]);
  if (!u || u.company_id !== input.companyId) throw new ValidationError('the unit does not belong to this company');
  if (!u.active) throw new ValidationError('the unit is not available for letting');
  const cust = await one(tx, 'SELECT name, status, is_customer FROM mdm.parties WHERE id = $1', [input.customerId]);
  if (!cust?.is_customer) throw new ValidationError('the tenant must be a customer');
  if (!(input.endDate > input.startDate)) throw new ValidationError('the tenancy must end after it starts');
  const n = termMonths(input.startDate, input.endDate);
  if (!n) throw new ValidationError('a tenancy runs for whole months, for example from 1 March to the last day of February');
  if (![1, 2, 3, 4, 6, 12].includes(input.installments)) throw new ValidationError('the rent is paid in 1, 2, 3, 4, 6 or 12 instalments');
  if (n % input.installments) throw new ValidationError(`${input.installments} instalments do not divide a term of ${n} months`);
  if (!(input.annualRent > 0)) throw new ValidationError('the yearly rent must be positive');
  const tc = await one(tx, 'SELECT 1 FROM fin.tax_codes WHERE country_code = $1 AND code = $2 AND active', [c.country_code, input.taxCode]);
  if (!tc) throw new ValidationError(`unknown tax code ${input.taxCode}`);
  await checkFree(tx, input.unitId, input.startDate, input.endDate);
  const no = await nextNumber(tx, input.companyId, 'lease', 'TC', input.startDate);
  return one(tx, `INSERT INTO re.leases (tenant_id, company_id, unit_id, customer_id, no, start_date, end_date, annual_rent, total_rent, installments, tax_code,
      deposit, registration_no, renewed_from, notes, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
    [input.companyId, input.unitId, input.customerId, no, input.startDate, input.endDate, roundMoney(input.annualRent), roundMoney(input.annualRent * n / 12),
      input.installments, input.taxCode, roundMoney(input.deposit ?? 0), input.registrationNo ?? null, input.renewedFrom ?? null, input.notes ?? null, ctx.userId]);
}

/** Sign the contract: it becomes active and its rent schedule is set out, one instalment at the start of each period. */
export async function activateLease(tx: Tx, ctx: Ctx, leaseId: string, input: { registrationNo?: string } = {}) {
  const l = await lease(tx, leaseId, true);
  await authorize(tx, ctx, 're.manage', { unitId: l.company_id });
  if (l.status !== 'draft') throw new ConflictError(`the contract is already ${l.status}`);
  const cust = await one(tx, 'SELECT name, status FROM mdm.parties WHERE id = $1', [l.customer_id]);
  if (cust.status !== 'active') throw new ValidationError(`${cust.name} is ${cust.status}: the tenant must be an approved customer`);
  const start = iso(l.start_date), end = iso(l.end_date);
  await checkFree(tx, l.unit_id, start, end, l.id);
  const n = termMonths(start, end)!, k = Number(l.installments), step = n / k;
  const each = roundMoney(Number(l.total_rent) / k);
  for (let i = 0; i < k; i++) {
    const from = addMonths(start, i * step), to = i === k - 1 ? end : addDays(addMonths(start, (i + 1) * step), -1);
    const amount = i === k - 1 ? roundMoney(Number(l.total_rent) - each * (k - 1)) : each;
    await tx.query(`INSERT INTO re.rent_schedule (tenant_id, lease_id, seq, due_date, period_from, period_to, amount) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6)`,
      [l.id, i + 1, from, from, to, amount]);
  }
  await tx.query(`UPDATE re.leases SET status = 'active', registration_no = coalesce($2, registration_no) WHERE id = $1`, [l.id, input.registrationNo ?? null]);
  return getLease(tx, ctx, l.id);
}

export async function listLeases(tx: Tx, ctx: Ctx, companyId: string, f: { status?: string } = {}) {
  await authorize(tx, ctx, 're.manage', { unitId: companyId });
  return many(tx, `SELECT l.*, c.name AS tenant_name, u.code AS unit_code, p.code AS property_code, p.name AS property_name,
      (SELECT count(*) FROM re.cheques q WHERE q.lease_id = l.id AND q.status = 'held')::int AS cheques_held,
      (SELECT count(*) FROM re.leases r WHERE r.renewed_from = l.id)::int AS renewals
    FROM re.leases l JOIN mdm.parties c ON c.id = l.customer_id JOIN re.units u ON u.id = l.unit_id JOIN re.properties p ON p.id = u.property_id
    WHERE l.company_id = $1 AND ($2::text IS NULL OR l.status = $2) ORDER BY l.status, p.code, u.code, l.start_date DESC`, [companyId, f.status ?? null]);
}

export async function getLease(tx: Tx, ctx: Ctx, id: string) {
  const l = await lease(tx, id);
  await authorize(tx, ctx, 're.manage', { unitId: l.company_id });
  const unit = await one(tx, `SELECT u.*, p.code AS property_code, p.name AS property_name FROM re.units u JOIN re.properties p ON p.id = u.property_id WHERE u.id = $1`, [l.unit_id]);
  const tenant = await one(tx, 'SELECT id, code, name FROM mdm.parties WHERE id = $1', [l.customer_id]);
  const schedule = await many(tx, `SELECT s.*, i.no AS invoice_no, i.gross_total FROM re.rent_schedule s LEFT JOIN fin.invoices i ON i.id = s.invoice_id WHERE s.lease_id = $1 ORDER BY s.seq`, [id]);
  for (const s of schedule) if (s.invoice_id) s.open = await outstanding(tx, s.invoice_id);
  const cheques = await many(tx, `SELECT q.*, s.seq, b.no AS bounce_invoice_no FROM re.cheques q LEFT JOIN re.rent_schedule s ON s.id = q.schedule_id
      LEFT JOIN fin.invoices b ON b.id = q.bounce_invoice_id WHERE q.lease_id = $1 ORDER BY q.due_date, q.cheque_no`, [id]);
  for (const q of cheques) if (q.bounce_invoice_id) q.bounce_open = await outstanding(tx, q.bounce_invoice_id);
  const deposits = await many(tx, 'SELECT * FROM re.deposit_moves WHERE lease_id = $1 ORDER BY date', [id]);
  const earned = Number((await one(tx, 'SELECT coalesce(sum(amount), 0) AS v FROM re.recognitions WHERE lease_id = $1', [id])).v);
  const invoiced = schedule.filter((s) => s.invoice_id).reduce((a, s) => a + Number(s.amount), 0);
  return { lease: l, unit, tenant, schedule, cheques, deposits, earned: roundMoney(earned), invoiced: roundMoney(invoiced), depositHeld: depositHeld(deposits) };
}

const depositHeld = (moves: any[]) => roundMoney(moves.reduce((s, m) => s + (m.kind === 'received' ? 1 : -1) * Number(m.amount), 0));

/** A renewal: a new draft contract for the same unit and tenant from the day after this one ends. */
export async function renewLease(tx: Tx, ctx: Ctx, leaseId: string, input: { annualRent: number; installments?: number; endDate?: string; taxCode?: string; deposit?: number }) {
  const l = await lease(tx, leaseId, true);
  await authorize(tx, ctx, 're.manage', { unitId: l.company_id });
  if (l.status !== 'active') throw new ConflictError('only an active contract is renewed');
  if (await one(tx, 'SELECT 1 FROM re.leases WHERE renewed_from = $1', [l.id])) throw new ConflictError('this contract is already renewed');
  const start = addDays(iso(l.end_date), 1);
  return createLease(tx, ctx, { companyId: l.company_id, unitId: l.unit_id, customerId: l.customer_id, startDate: start, endDate: input.endDate ?? addDays(addMonths(start, 12), -1),
    annualRent: input.annualRent, installments: input.installments ?? Number(l.installments), taxCode: input.taxCode ?? l.tax_code,
    deposit: input.deposit ?? Number(l.deposit), renewedFrom: l.id, notes: `Renewal of ${l.no}` });
}

// --- Cheques -----------------------------------------------------------------------------------
export interface ChequeInput { chequeNo: string; bankName: string; dueDate: string; amount: number; seq?: number }

async function takeCheque(tx: Tx, ctx: Ctx, l: any, date: string, q: ChequeInput, replaces?: string) {
  if (!q.chequeNo?.trim() || !q.bankName?.trim()) throw new ValidationError('each cheque needs its number and bank');
  const schedule = q.seq ? await one(tx, 'SELECT * FROM re.rent_schedule WHERE lease_id = $1 AND seq = $2 AND NOT cancelled', [l.id, q.seq])
    : await one(tx, 'SELECT * FROM re.rent_schedule WHERE lease_id = $1 AND due_date = $2 AND NOT cancelled', [l.id, q.dueDate]);
  if (q.seq && !schedule) throw new ValidationError(`instalment ${q.seq} is not on this contract`);
  if (await one(tx, `SELECT 1 FROM re.cheques WHERE lease_id = $1 AND cheque_no = $2 AND bank_name = $3 AND status IN ('held','deposited')`, [l.id, q.chequeNo.trim(), q.bankName.trim()])) {
    throw new ConflictError(`cheque ${q.chequeNo} of ${q.bankName} is already recorded`);
  }
  const pay = await recordPayment(tx, ctx, { companyId: l.company_id, kind: 'receipt', partyId: l.customer_id, date, bankAccount: 'role:pdc_received',
    amount: q.amount, reference: `PDC ${q.chequeNo.trim()} ${q.bankName.trim()} due ${q.dueDate}, ${l.no}` });
  return one(tx, `INSERT INTO re.cheques (tenant_id, company_id, lease_id, schedule_id, cheque_no, bank_name, due_date, amount, payment_id, replaces_id)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [l.company_id, l.id, schedule?.id ?? null, q.chequeNo.trim(), q.bankName.trim(), q.dueDate, roundMoney(q.amount), pay.id, replaces ?? null]);
}

/** The tenant's post-dated cheques, received at signing: held in 1050 until each is deposited on its date. */
export async function receiveCheques(tx: Tx, ctx: Ctx, leaseId: string, input: { date: string; cheques: ChequeInput[] }) {
  const l = await lease(tx, leaseId, true);
  await authorize(tx, ctx, 're.manage', { unitId: l.company_id });
  if (l.status !== 'active') throw new ConflictError('cheques are taken on an active contract');
  if (!input.cheques?.length) throw new ValidationError('enter at least one cheque');
  const out = [];
  for (const q of input.cheques) out.push(await takeCheque(tx, ctx, l, input.date, q));
  return out;
}

async function cheque(tx: Tx, id: string) {
  const q = await one(tx, 'SELECT * FROM re.cheques WHERE id = $1 FOR UPDATE', [id]);
  if (!q) throw new NotFoundError('cheque');
  return q;
}

export async function depositCheque(tx: Tx, ctx: Ctx, chequeId: string, input: { date: string; bankAccount: string }) {
  const q = await cheque(tx, chequeId);
  await authorize(tx, ctx, 're.post', { unitId: q.company_id });
  if (q.status !== 'held') throw new ConflictError(`the cheque is ${q.status}`);
  if (input.date < iso(q.due_date)) throw new ValidationError(`a post-dated cheque is deposited on or after its date (${iso(q.due_date)})`);
  const bank = await bankAccount(tx, q.company_id, input.bankAccount);
  const l = await lease(tx, q.lease_id);
  const j = await post(tx, ctx, { companyId: q.company_id, type: 'lease', date: input.date, memo: `Cheque ${q.cheque_no} ${q.bank_name} deposited, ${l.no}`, source: { type: 're.cheque', id: q.id },
    lines: [{ account: bank.id, debit: Number(q.amount) }, { account: 'role:pdc_received', credit: Number(q.amount), partyId: l.customer_id }] });
  return one(tx, `UPDATE re.cheques SET status = 'deposited', deposited_on = $2, deposit_journal_id = $3, bank_account_id = $4 WHERE id = $1 RETURNING *`, [q.id, input.date, j.id, bank.id]);
}

/** Bill the tenant again for a cheque that did not pay (bounced or handed back), clearing it out of 1050, plus any charge. */
async function billCheque(tx: Tx, ctx: Ctx, q: any, l: any, date: string, text: string, charge = 0) {
  const c = await company(tx, l.company_id);
  const os = await one(tx, `SELECT code FROM fin.tax_codes WHERE country_code = $1 AND category = 'out_of_scope' AND active ORDER BY code LIMIT 1`, [c.country_code]);
  if (!os) throw new ValidationError('this country pack has no out-of-scope tax code to bill a returned cheque with');
  const pdc = await ensureRoleAccount(tx, l.company_id, 'pdc_received');
  const lines = [{ description: text, quantity: 1, unitPrice: Number(q.amount), taxCode: os.code, account: pdc }];
  if (charge > 0) lines.push({ description: `Returned cheque charge, cheque ${q.cheque_no}`, quantity: 1, unitPrice: roundMoney(charge), taxCode: os.code, account: (await resolveAccount(tx, l.company_id, '4100')).id });
  const inv = await postInvoice(tx, ctx, (await createInvoice(tx, ctx, { companyId: l.company_id, kind: 'sales_invoice', partyId: l.customer_id, date, dueDate: date, lines,
    source: { type: 're.cheque', id: q.id }, notes: `Tenancy ${l.no}` })).id);
  // Whatever of the cheque was not yet set against rent is set against this, so the tenant owes exactly what is unpaid.
  const used = Number((await one(tx, 'SELECT coalesce(sum(amount), 0) AS v FROM fin.allocations WHERE payment_id = $1', [q.payment_id])).v);
  const free = roundMoney(Number(q.amount) - used);
  if (free > 0) await allocateAdvance(tx, ctx, { paymentId: q.payment_id, invoiceId: inv.id, amount: Math.min(free, await outstanding(tx, inv.id)), date });
  return inv;
}

export async function bounceCheque(tx: Tx, ctx: Ctx, chequeId: string, input: { date: string; reason: string; charge?: number }) {
  const q = await cheque(tx, chequeId);
  await authorize(tx, ctx, 're.post', { unitId: q.company_id });
  if (q.status !== 'deposited') throw new ConflictError('only a deposited cheque can bounce');
  const l = await lease(tx, q.lease_id);
  await post(tx, ctx, { companyId: q.company_id, type: 'lease', date: input.date, memo: `Cheque ${q.cheque_no} ${q.bank_name} returned unpaid: ${input.reason}`, source: { type: 're.cheque.bounce', id: q.id },
    lines: [{ account: 'role:pdc_received', debit: Number(q.amount), partyId: l.customer_id }, { account: q.bank_account_id, credit: Number(q.amount) }] });
  const inv = await billCheque(tx, ctx, q, l, input.date, `Cheque ${q.cheque_no} (${q.bank_name}) returned unpaid: ${input.reason}`, input.charge ?? 0);
  return one(tx, `UPDATE re.cheques SET status = 'bounced', bounced_on = $2, bounce_reason = $3, bounce_invoice_id = $4 WHERE id = $1 RETURNING *`, [q.id, input.date, input.reason, inv.id]);
}

/** A cheque handed back to the tenant before it is deposited (paid another way, or the contract ended early). */
export async function returnCheque(tx: Tx, ctx: Ctx, chequeId: string, input: { date: string; reason: string }) {
  const q = await cheque(tx, chequeId);
  await authorize(tx, ctx, 're.manage', { unitId: q.company_id });
  if (q.status !== 'held') throw new ConflictError(`the cheque is ${q.status}`);
  const l = await lease(tx, q.lease_id);
  const inv = await billCheque(tx, ctx, q, l, input.date, `Cheque ${q.cheque_no} (${q.bank_name}) handed back: ${input.reason}`);
  return one(tx, `UPDATE re.cheques SET status = 'returned', bounce_reason = $2, bounce_invoice_id = $3 WHERE id = $1 RETURNING *`, [q.id, input.reason, inv.id]);
}

/** A new cheque for one that bounced: it pays what the tenant was billed for the bounced one. */
export async function replaceCheque(tx: Tx, ctx: Ctx, chequeId: string, input: { date: string } & ChequeInput) {
  const old = await cheque(tx, chequeId);
  await authorize(tx, ctx, 're.manage', { unitId: old.company_id });
  if (!['bounced', 'returned'].includes(old.status)) throw new ConflictError('replace a cheque that bounced or was handed back');
  if (await one(tx, 'SELECT 1 FROM re.cheques WHERE replaces_id = $1', [old.id])) throw new ConflictError('this cheque is already replaced');
  const l = await lease(tx, old.lease_id);
  const schedule = old.schedule_id ? await one(tx, 'SELECT seq FROM re.rent_schedule WHERE id = $1', [old.schedule_id]) : null;
  const q = await takeCheque(tx, ctx, l, input.date, { ...input, seq: input.seq ?? schedule?.seq }, old.id);
  const open = old.bounce_invoice_id ? await outstanding(tx, old.bounce_invoice_id) : 0;
  if (open > 0) await allocateAdvance(tx, ctx, { paymentId: q.payment_id, invoiceId: old.bounce_invoice_id, amount: Math.min(open, Number(q.amount)), date: input.date });
  return q;
}

export async function listCheques(tx: Tx, ctx: Ctx, companyId: string, f: { status?: string; dueBy?: string } = {}) {
  await authorize(tx, ctx, 're.manage', { unitId: companyId });
  return many(tx, `SELECT q.*, l.no AS lease_no, c.name AS tenant_name, u.code AS unit_code, p.code AS property_code
      FROM re.cheques q JOIN re.leases l ON l.id = q.lease_id JOIN mdm.parties c ON c.id = l.customer_id JOIN re.units u ON u.id = l.unit_id JOIN re.properties p ON p.id = u.property_id
     WHERE q.company_id = $1 AND ($2::text IS NULL OR q.status = $2) AND ($3::date IS NULL OR q.due_date <= $3) ORDER BY q.due_date, q.cheque_no`,
    [companyId, f.status ?? null, f.dueBy ?? null]);
}

// --- Rent ---------------------------------------------------------------------------------------
/** Invoice every instalment due by the date (each on its own due date), into deferred revenue, settled from its cheque. */
export async function invoiceDueRent(tx: Tx, ctx: Ctx, companyId: string, input: { upTo: string }) {
  await authorize(tx, ctx, 're.post', { unitId: companyId });
  const due = await many(tx, `SELECT s.*, l.no, l.customer_id, l.tax_code, u.code AS unit_code, p.name AS property_name
      FROM re.rent_schedule s JOIN re.leases l ON l.id = s.lease_id JOIN re.units u ON u.id = l.unit_id JOIN re.properties p ON p.id = u.property_id
     WHERE l.company_id = $1 AND l.status IN ('active','ended','terminated') AND s.invoice_id IS NULL AND NOT s.cancelled AND s.due_date <= $2
     ORDER BY s.due_date, l.no FOR UPDATE OF s`, [companyId, input.upTo]);
  const deferred = await ensureRoleAccount(tx, companyId, 'deferred_revenue');
  const out = [];
  for (const s of due) {
    const date = iso(s.due_date);
    const inv = await postInvoice(tx, ctx, (await createInvoice(tx, ctx, { companyId, kind: 'sales_invoice', partyId: s.customer_id, date, dueDate: date,
      lines: [{ description: `Rent, ${s.property_name} unit ${s.unit_code}, ${iso(s.period_from)} to ${iso(s.period_to)} (tenancy ${s.no}, instalment ${s.seq})`,
        quantity: 1, unitPrice: Number(s.amount), taxCode: s.tax_code, account: deferred }],
      source: { type: 're.lease', id: s.lease_id }, notes: `Tenancy ${s.no}` })).id);
    await tx.query('UPDATE re.rent_schedule SET invoice_id = $2 WHERE id = $1', [s.id, inv.id]);
    let settled = 0;
    for (const q of await many(tx, `SELECT * FROM re.cheques WHERE schedule_id = $1 AND status IN ('held','deposited') ORDER BY due_date`, [s.id])) {
      const used = Number((await one(tx, 'SELECT coalesce(sum(amount), 0) AS v FROM fin.allocations WHERE payment_id = $1', [q.payment_id])).v);
      const amt = Math.min(roundMoney(Number(q.amount) - used), await outstanding(tx, inv.id));
      if (amt > 0) { await allocateAdvance(tx, ctx, { paymentId: q.payment_id, invoiceId: inv.id, amount: amt, date }); settled += amt; }
    }
    out.push({ lease_no: s.no, seq: s.seq, invoice_id: inv.id, invoice_no: inv.no, gross: Number(inv.gross_total), settled_from_cheque: roundMoney(settled), open: await outstanding(tx, inv.id) });
  }
  return { invoiced: out.length, invoices: out };
}

/** The rent earned in each month, by the days let: the last month takes what is left, so the term earns exactly its rent. */
function earnedIn(l: any, month: string, already: number): number {
  const start = iso(l.start_date), end = iso(l.end_date);
  const ms = monthStart(month), me = monthEnd(month);
  if (me < start || ms > end) return 0;
  const total = Number(l.total_rent), termDays = days(start, end);
  if (me >= end) return roundMoney(total - already);
  const from = ms < start ? start : ms;
  return roundMoney(total * days(from, me) / termDays);
}

async function writeRecognitions(tx: Tx, ctx: Ctx, companyId: string, date: string, memo: string, lines: PostingLine[], rows: Array<{ lease: string; month: string; amount: number }>) {
  if (!rows.length) return null;
  await ensureRoleAccount(tx, companyId, 'rental_income');
  const j = await post(tx, ctx, { companyId, type: 'lease', date, memo, source: { type: 're.recognition', id: crypto.randomUUID() }, lines });
  for (const r of rows) {
    await tx.query('INSERT INTO re.recognitions (tenant_id, lease_id, month, amount, journal_id) VALUES (app.tenant(), $1, $2, $3, $4)', [r.lease, monthStart(r.month), r.amount, j.id]);
  }
  return j;
}

/** Earn the rent of a month (YYYY-MM) for every contract let in it: Dr 2300 deferred revenue, Cr 4030 rental income. */
export async function recogniseRent(tx: Tx, ctx: Ctx, companyId: string, input: { month: string }) {
  await authorize(tx, ctx, 're.post', { unitId: companyId });
  if (!/^\d{4}-\d{2}$/.test(input.month)) throw new ValidationError('the month is YYYY-MM');
  const month = `${input.month}-01`, me = monthEnd(month);
  await ensureRoleAccount(tx, companyId, 'deferred_revenue');
  const leases = await many(tx, `SELECT * FROM re.leases WHERE company_id = $1 AND status IN ('active','ended') AND start_date <= $3 AND end_date >= $2 ORDER BY no`, [companyId, month, me]);
  const lines: PostingLine[] = [], rows: Array<{ lease: string; month: string; amount: number }> = [];
  for (const l of leases) {
    const a = await recogniseLeaseAt(tx, l, month, lines, 0, 0, '');
    if (a > 0) rows.push({ lease: l.id, month, amount: a });
  }
  const j = await writeRecognitions(tx, ctx, companyId, me, `Rent earned, ${input.month}`, lines, rows);
  return { month: input.month, leases: rows.length, amount: roundMoney(rows.reduce((s, r) => s + r.amount, 0)), journal_no: j?.no ?? null };
}

/**
 * End a contract early. Instalments not yet due are stopped and their cheques handed back;
 * the rent to the end date is earned, and so is anything already invoiced beyond it (kept, as tenancy contracts usually provide).
 */
export async function terminateLease(tx: Tx, ctx: Ctx, leaseId: string, input: { date: string; reason: string }) {
  const l = await lease(tx, leaseId, true);
  await authorize(tx, ctx, 're.post', { unitId: l.company_id });
  if (l.status !== 'active') throw new ConflictError(`the contract is ${l.status}`);
  const start = iso(l.start_date), end = iso(l.end_date);
  if (input.date < start || input.date >= end) throw new ValidationError(`the end date falls within the term (${start} to ${end}); at the end of the term, use End instead`);
  const stopped = await many(tx, `UPDATE re.rent_schedule SET cancelled = true WHERE lease_id = $1 AND invoice_id IS NULL AND due_date > $2 RETURNING id`, [l.id, input.date]);
  for (const q of await many(tx, `SELECT id FROM re.cheques WHERE lease_id = $1 AND status = 'held' AND (schedule_id = ANY($2) OR due_date > $3)`, [l.id, stopped.map((s) => s.id), input.date])) {
    await returnCheque(tx, ctx, q.id, { date: input.date, reason: `tenancy ${l.no} ended on ${input.date}` });
  }
  // Earn month by month to the end date, as if the term ended then; what is billed beyond it is earned with the last month.
  const last = monthStart(input.date);
  if (await one(tx, 'SELECT 1 FROM re.recognitions WHERE lease_id = $1 AND month >= $2', [l.id, last])) {
    throw new ValidationError(`the rent for ${last.slice(0, 7)} is already earned; end the tenancy in a later month`);
  }
  const shortened = { ...l, end_date: input.date, total_rent: roundMoney(Number(l.total_rent) * days(start, input.date) / days(start, end)) };
  const billable = Number((await one(tx, 'SELECT coalesce(sum(amount), 0) AS v FROM re.rent_schedule WHERE lease_id = $1 AND NOT cancelled', [l.id])).v);
  const kept = Math.max(0, roundMoney(billable - Number(shortened.total_rent)));
  const lines: PostingLine[] = [], rows: Array<{ lease: string; month: string; amount: number }> = [];
  for (let m = monthStart(start); m <= last; m = addMonths(m, 1)) {
    const pending = rows.reduce((s, r) => s + r.amount, 0);
    const a = await recogniseLeaseAt(tx, shortened, m, lines, pending, m === last ? kept : 0, m === last && kept > 0 ? `, with ${kept.toFixed(2)} billed beyond ${input.date} kept` : '');
    if (a > 0) rows.push({ lease: l.id, month: m, amount: a });
  }
  await writeRecognitions(tx, ctx, l.company_id, input.date, `Tenancy ${l.no} ended early on ${input.date}: ${input.reason}`, lines, rows);
  await tx.query(`UPDATE re.leases SET status = 'terminated', terminated_on = $2, notes = concat_ws(E'\\n', notes, $3::text) WHERE id = $1`, [l.id, input.date, `Ended early: ${input.reason}`]);
  return getLease(tx, ctx, l.id);
}

/** A contract's rent for one month (none when already earned), counting amounts of this same run not written yet. */
async function recogniseLeaseAt(tx: Tx, l: any, month: string, lines: PostingLine[], pending: number, extra: number, note: string) {
  const done = await one(tx, 'SELECT 1 FROM re.recognitions WHERE lease_id = $1 AND month = $2', [l.id, monthStart(month)]);
  if (done) return 0;
  const already = Number((await one(tx, 'SELECT coalesce(sum(amount), 0) AS v FROM re.recognitions WHERE lease_id = $1', [l.id])).v) + pending;
  const amount = roundMoney(earnedIn(l, month, already) + extra);
  if (amount <= 0) return 0;
  lines.push({ account: 'role:deferred_revenue', debit: amount, partyId: l.customer_id, description: `${l.no} ${month.slice(0, 7)}${note}` },
    { account: 'role:rental_income', credit: amount, description: `${l.no} ${month.slice(0, 7)}${note}` });
  return amount;
}

/** The tenant has moved out at the end of the term: the unit is free again. */
export async function endLease(tx: Tx, ctx: Ctx, leaseId: string, input: { date: string }) {
  const l = await lease(tx, leaseId, true);
  await authorize(tx, ctx, 're.manage', { unitId: l.company_id });
  if (l.status !== 'active') throw new ConflictError(`the contract is ${l.status}`);
  if (input.date < iso(l.end_date)) throw new ValidationError(`the term runs to ${iso(l.end_date)}; to end it sooner, use End early`);
  await tx.query(`UPDATE re.leases SET status = 'ended' WHERE id = $1`, [l.id]);
  return getLease(tx, ctx, l.id);
}

// --- Security deposits -----------------------------------------------------------------------
export async function receiveDeposit(tx: Tx, ctx: Ctx, leaseId: string, input: { date: string; bankAccount: string; amount: number }) {
  const l = await lease(tx, leaseId, true);
  await authorize(tx, ctx, 're.manage', { unitId: l.company_id });
  if (!['draft', 'active'].includes(l.status)) throw new ConflictError(`the contract is ${l.status}`);
  const held = depositHeld(await many(tx, 'SELECT * FROM re.deposit_moves WHERE lease_id = $1', [l.id]));
  const amount = roundMoney(input.amount);
  if (!(amount > 0) || held + amount > Number(l.deposit) + 0.0005) throw new ValidationError(`the contract asks for a deposit of ${Number(l.deposit).toFixed(2)}; ${held.toFixed(2)} is held`);
  const bank = await bankAccount(tx, l.company_id, input.bankAccount);
  await ensureRoleAccount(tx, l.company_id, 'tenant_deposits');
  const moveId = crypto.randomUUID();
  const j = await post(tx, ctx, { companyId: l.company_id, type: 'lease', date: input.date, memo: `Security deposit received, ${l.no}`, source: { type: 're.deposit', id: moveId },
    lines: [{ account: bank.id, debit: amount }, { account: 'role:tenant_deposits', credit: amount, partyId: l.customer_id, description: `Deposit ${l.no}` }] });
  return one(tx, `INSERT INTO re.deposit_moves (tenant_id, id, lease_id, kind, date, amount, journal_id, created_by) VALUES (app.tenant(), $6, $1, 'received', $2, $3, $4, $5) RETURNING *`,
    [l.id, input.date, amount, j.id, ctx.userId, moveId]);
}

/** Pay the deposit back when the tenant leaves, keeping any part for damage or dues (other income). */
export async function refundDeposit(tx: Tx, ctx: Ctx, leaseId: string, input: { date: string; bankAccount: string; refund: number; keep?: number; reason?: string }) {
  const l = await lease(tx, leaseId, true);
  await authorize(tx, ctx, 're.post', { unitId: l.company_id });
  if (!['ended', 'terminated'].includes(l.status)) throw new ConflictError('the deposit is settled once the tenancy has ended');
  const held = depositHeld(await many(tx, 'SELECT * FROM re.deposit_moves WHERE lease_id = $1', [l.id]));
  const refund = roundMoney(input.refund ?? 0), keep = roundMoney(input.keep ?? 0);
  if (refund < 0 || keep < 0 || refund + keep <= 0) throw new ValidationError('enter what is paid back and what is kept');
  if (refund + keep > held + 0.0005) throw new ValidationError(`${held.toFixed(2)} of deposit is held`);
  if (keep > 0 && !input.reason?.trim()) throw new ValidationError('say why part of the deposit is kept');
  const lines: PostingLine[] = [{ account: 'role:tenant_deposits', debit: roundMoney(refund + keep), partyId: l.customer_id, description: `Deposit ${l.no}` }];
  if (refund > 0) lines.push({ account: (await bankAccount(tx, l.company_id, input.bankAccount)).id, credit: refund });
  if (keep > 0) lines.push({ account: '4100', credit: keep, description: `Deposit kept, ${l.no}: ${input.reason}` });
  const j = await post(tx, ctx, { companyId: l.company_id, type: 'lease', date: input.date, memo: `Security deposit settled, ${l.no}`, source: { type: 're.deposit', id: crypto.randomUUID() }, lines });
  const out = [];
  if (refund > 0) out.push(await one(tx, `INSERT INTO re.deposit_moves (tenant_id, lease_id, kind, date, amount, journal_id, created_by) VALUES (app.tenant(), $1, 'refunded', $2, $3, $4, $5) RETURNING *`, [l.id, input.date, refund, j.id, ctx.userId]));
  if (keep > 0) out.push(await one(tx, `INSERT INTO re.deposit_moves (tenant_id, lease_id, kind, date, amount, reason, journal_id, created_by) VALUES (app.tenant(), $1, 'kept', $2, $3, $4, $5, $6) RETURNING *`, [l.id, input.date, keep, input.reason, j.id, ctx.userId]));
  return { journal_no: j.no, moves: out };
}

// --- Rent roll ---------------------------------------------------------------------------------
/** Every unit on a date: who is in it, on what rent, until when, what they owe, and the portfolio's occupancy. */
export async function rentRoll(tx: Tx, ctx: Ctx, companyId: string, input: { date: string }) {
  await authorize(tx, ctx, 're.manage', { unitId: companyId });
  const d = input.date;
  const units = await many(tx, `SELECT u.id, u.code, u.unit_type, u.area_sqm::float, u.market_rent::float, u.active, p.code AS property_code, p.name AS property_name,
      l.id AS lease_id, l.no AS lease_no, l.start_date, l.end_date, l.annual_rent::float, l.customer_id, c.name AS tenant_name
    FROM re.units u JOIN re.properties p ON p.id = u.property_id
    LEFT JOIN re.leases l ON l.unit_id = u.id AND l.status = 'active' AND l.start_date <= $2 AND l.end_date >= $2
    LEFT JOIN mdm.parties c ON c.id = l.customer_id
    WHERE p.company_id = $1 ORDER BY p.code, u.code`, [companyId, d]);
  const in30 = addDays(d, 30), in90 = addDays(d, 90);
  for (const u of units) {
    if (!u.lease_id) continue;
    const owed = await one(tx, `SELECT coalesce(sum(i.gross_total - coalesce((SELECT sum(amount) FROM fin.allocations a WHERE a.invoice_id = i.id), 0)), 0)::float AS v
        FROM fin.invoices i WHERE i.status = 'posted' AND i.kind = 'sales_invoice' AND i.party_id = $2 AND i.due_date <= $3
          AND ((i.source_type = 're.lease' AND i.source_id = $1) OR (i.source_type = 're.cheque' AND i.source_id IN (SELECT id FROM re.cheques WHERE lease_id = $1)))`, [u.lease_id, u.customer_id, d]);
    const q = await one(tx, `SELECT count(*)::int AS n, coalesce(sum(amount), 0)::float AS v FROM re.cheques WHERE lease_id = $1 AND status = 'held'`, [u.lease_id]);
    const dep = depositHeld(await many(tx, 'SELECT * FROM re.deposit_moves WHERE lease_id = $1', [u.lease_id]));
    const endIso = iso(u.end_date);
    Object.assign(u, { arrears: roundMoney(owed.v), cheques_held: q.n, cheques_held_amount: roundMoney(q.v), deposit_held: dep, days_to_expiry: days(d, endIso) - 1,
      renewed: !!(await one(tx, 'SELECT 1 FROM re.leases WHERE renewed_from = $1', [u.lease_id])) });
  }
  const active = units.filter((u) => u.active);
  const let_ = active.filter((u) => u.lease_id);
  const vacant = active.filter((u) => !u.lease_id);
  const chequesDue = await one(tx, `SELECT count(*)::int AS n, coalesce(sum(amount), 0)::float AS v FROM re.cheques WHERE company_id = $1 AND status = 'held' AND due_date <= $2`, [companyId, in30]);
  const bounced = await one(tx, `SELECT count(*)::int AS n FROM re.cheques q WHERE q.company_id = $1 AND q.status = 'bounced' AND NOT EXISTS (SELECT 1 FROM re.cheques r WHERE r.replaces_id = q.id)`, [companyId]);
  return {
    date: d, units,
    summary: {
      units: active.length, let: let_.length, vacant: vacant.length, occupancyPct: active.length ? roundMoney(let_.length / active.length * 100) : 0,
      rentRoll: roundMoney(let_.reduce((s, u) => s + u.annual_rent, 0)), vacancyLoss: roundMoney(vacant.reduce((s, u) => s + u.market_rent, 0)),
      arrears: roundMoney(let_.reduce((s, u) => s + u.arrears, 0)),
      expiring90: let_.filter((u) => iso(u.end_date) <= in90 && !u.renewed).length,
      chequesDue30: chequesDue.n, chequesDue30Amount: roundMoney(chequesDue.v), bouncedNotReplaced: bounced.n,
    },
  };
}
