import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Tx } from '../core/db.ts';
import { authorize } from '../iam/authz.ts';
import { company, post, resolveAccount, roundMoney } from '../fin/ledger.ts';
import { ensureRoleAccount } from '../fin/setup.ts';
import { allocateAdvance, createInvoice, outstanding, postInvoice, recordPayment, settleWithAccount } from '../fin/documents.ts';
import { createProject } from '../prj/service.ts';

/**
 * Contracting. A main contract carries its bill of quantities (BOQ); approved
 * variations become BOQ lines of their own. Each interim payment certificate
 * (IPC) measures the work done to date, line by line, and bills the difference
 * to the last certificate:
 *   sales invoice      Dr 1100 AR (client) work + tax | Cr 4020 contract revenue (project) | Cr output tax
 *   retention          Dr 1120 retention receivable   | Cr 1100 AR    (the client keeps it back)
 *   advance recovery   the client's advance, left on account when received, is set against the invoice
 * so what stays open on the invoice is what the client pays now. Retention is
 * received later (Dr bank, Cr 1120): usually half at completion and the rest
 * after the defects liability period. Tax is charged on the full work certified.
 * Subcontractors are certified the same way, by percentage complete:
 *   purchase invoice   Dr 5020 subcontract cost (project) + input tax | Cr 2000 AP
 *   retention          Dr 2000 AP | Cr 2060 retention payable, paid when their defects period ends.
 * Every contract has a project, so its revenue meets the costs booked to it
 * (subcontractors, purchases, timesheets, expenses).
 */

export interface BoqLine { itemNo: string; description: string; unit: string; quantity: number; rate: number }
export interface ContractInput {
  companyId: string; code: string; name: string; customerId: string; taxCode: string;
  retentionPct?: number; retentionCapPct?: number | null; advancePct?: number; defectsMonths?: number;
  startDate: string; endDate?: string; boq: BoqLine[];
}

const lineAmount = (q: number, r: number) => roundMoney(q * r);

async function contract(tx: Tx, id: string, lock = false) {
  const c = await one(tx, `SELECT * FROM con.contracts WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!c) throw new NotFoundError('contract');
  return c;
}

async function taxRate(tx: Tx, companyId: string, code: string) {
  const c = await company(tx, companyId);
  const tc = await one(tx, 'SELECT rate FROM fin.tax_codes WHERE country_code = $1 AND code = $2 AND active', [c.country_code, code]);
  if (!tc) throw new ValidationError(`unknown tax code ${code}`);
  return Number(tc.rate);
}

/** A cash or bank account of the company (money in or out goes through one). */
export async function bankAccount(tx: Tx, companyId: string, ref: string) {
  const a = await resolveAccount(tx, companyId, ref);
  const r = await one(tx, 'SELECT system_role, control, type FROM fin.accounts WHERE id = $1', [a.id]);
  if (r.type !== 'asset' || r.control || (!['cash', 'bank'].includes(r.system_role ?? '') && !a.code.startsWith('10')) || r.system_role === 'pdc_received') {
    throw new ValidationError('choose a cash or bank account');
  }
  return a;
}

async function contractValue(tx: Tx, contractId: string): Promise<number> {
  return roundMoney(Number((await one(tx, 'SELECT coalesce(sum(amount), 0) AS v FROM con.boq_items WHERE contract_id = $1', [contractId])).v));
}

export async function createContract(tx: Tx, ctx: Ctx, input: ContractInput) {
  await authorize(tx, ctx, 'con.manage', { unitId: input.companyId });
  const c = await company(tx, input.companyId);
  if (!input.boq?.length) throw new ValidationError('a contract needs its bill of quantities (at least one line)');
  await taxRate(tx, input.companyId, input.taxCode);
  const seen = new Set<string>();
  for (const [i, l] of input.boq.entries()) {
    if (!l.itemNo?.trim() || !l.description?.trim()) throw new ValidationError(`BOQ line ${i + 1}: item number and description are needed`);
    if (seen.has(l.itemNo.trim())) throw new ValidationError(`BOQ item ${l.itemNo} appears twice`);
    seen.add(l.itemNo.trim());
    if (!(l.quantity > 0) || !(l.rate > 0)) throw new ValidationError(`BOQ line ${i + 1}: quantity and rate must be positive`);
  }
  const value = roundMoney(input.boq.reduce((s, l) => s + lineAmount(l.quantity, l.rate), 0));
  if (await one(tx, 'SELECT 1 FROM con.contracts WHERE company_id = $1 AND code = $2', [input.companyId, input.code])) throw new ConflictError(`contract ${input.code} already exists`);
  const project = await createProject(tx, ctx, { companyId: input.companyId, code: input.code, name: input.name, customerId: input.customerId,
    billing: 'fixed_price', currency: c.base_currency, contractValue: value, startDate: input.startDate, endDate: input.endDate });
  const k = await one(tx, `INSERT INTO con.contracts (tenant_id, company_id, code, name, customer_id, project_id, currency, tax_code, retention_pct, retention_cap_pct,
      advance_pct, defects_months, start_date, end_date, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
    [input.companyId, input.code, input.name, input.customerId, project.id, c.base_currency, input.taxCode, input.retentionPct ?? 10, input.retentionCapPct ?? null,
      input.advancePct ?? 0, input.defectsMonths ?? 12, input.startDate, input.endDate ?? null, ctx.userId]);
  for (const [i, l] of input.boq.entries()) {
    await tx.query(`INSERT INTO con.boq_items (tenant_id, contract_id, line_no, item_no, description, unit, quantity, rate, amount)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8)`, [k.id, i + 1, l.itemNo.trim(), l.description.trim(), l.unit || 'item', l.quantity, l.rate, lineAmount(l.quantity, l.rate)]);
  }
  return getContract(tx, ctx, k.id);
}

export async function listContracts(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'con.manage', { unitId: companyId });
  return many(tx, `SELECT k.*, p.name AS customer_name, pr.code AS project_code,
      (SELECT coalesce(sum(amount), 0) FROM con.boq_items b WHERE b.contract_id = k.id)::float AS value,
      (SELECT coalesce(max(cumulative_work), 0) FROM con.certificates c WHERE c.contract_id = k.id AND c.status = 'posted')::float AS certified,
      (SELECT count(*) FROM con.variations v WHERE v.contract_id = k.id AND v.status = 'pending')::int AS pending_variations
    FROM con.contracts k JOIN mdm.parties p ON p.id = k.customer_id JOIN prj.projects pr ON pr.id = k.project_id
    WHERE k.company_id = $1 ORDER BY k.status, k.code`, [companyId]);
}

/** The contract with its BOQ, variations, certificates, subcontracts and where it stands. */
export async function getContract(tx: Tx, ctx: Ctx, id: string) {
  const k = await contract(tx, id);
  await authorize(tx, ctx, 'con.manage', { unitId: k.company_id });
  const last = await one(tx, `SELECT id FROM con.certificates WHERE contract_id = $1 AND status = 'posted' ORDER BY no DESC LIMIT 1`, [id]);
  const boq = await many(tx, `SELECT b.*, coalesce(l.cumulative_qty, 0)::float AS certified_qty, coalesce(l.cumulative_amount, 0)::float AS certified_amount
      FROM con.boq_items b LEFT JOIN con.certificate_lines l ON l.boq_item_id = b.id AND l.certificate_id = $2
     WHERE b.contract_id = $1 ORDER BY b.line_no`, [id, last?.id ?? null]);
  const variations = await many(tx, 'SELECT * FROM con.variations WHERE contract_id = $1 ORDER BY no', [id]);
  const certificates = await many(tx, `SELECT c.*, i.no AS invoice_no, i.gross_total, r.no AS retention_no
      FROM con.certificates c LEFT JOIN fin.invoices i ON i.id = c.invoice_id LEFT JOIN fin.payments r ON r.id = c.retention_payment_id
     WHERE c.contract_id = $1 ORDER BY c.no`, [id]);
  for (const c of certificates) if (c.invoice_id) c.open = await outstanding(tx, c.invoice_id);
  const subcontracts = await many(tx, `SELECT s.*, p.name AS supplier_name,
      (SELECT coalesce(max(cumulative_work), 0) FROM con.sub_certificates x WHERE x.subcontract_id = s.id)::float AS certified,
      (SELECT coalesce(max(cumulative_pct), 0) FROM con.sub_certificates x WHERE x.subcontract_id = s.id)::float AS pct,
      ((SELECT coalesce(sum(retention_this), 0) FROM con.sub_certificates x WHERE x.subcontract_id = s.id)
        - (SELECT coalesce(sum(amount), 0) FROM con.sub_retention_payments y WHERE y.subcontract_id = s.id))::float AS retention_held
    FROM con.subcontracts s JOIN mdm.parties p ON p.id = s.supplier_id WHERE s.contract_id = $1 ORDER BY s.code`, [id]);
  const receipts = await many(tx, `SELECT r.*, j.no AS journal_no FROM con.retention_receipts r JOIN fin.journals j ON j.id = r.journal_id WHERE r.contract_id = $1 ORDER BY r.date`, [id]);
  return { contract: k, boq, variations, certificates, subcontracts, retentionReceipts: receipts, summary: await summary(tx, k) };
}

async function summary(tx: Tx, k: any) {
  const value = await contractValue(tx, k.id);
  const original = roundMoney(Number((await one(tx, 'SELECT coalesce(sum(amount), 0) AS v FROM con.boq_items WHERE contract_id = $1 AND variation_id IS NULL', [k.id])).v));
  const pending = roundMoney(Number((await one(tx, `SELECT coalesce(sum(amount), 0) AS v FROM con.variations WHERE contract_id = $1 AND status = 'pending'`, [k.id])).v));
  const certs = await one(tx, `SELECT coalesce(max(cumulative_work), 0)::float AS certified, coalesce(sum(retention_this), 0)::float AS retention,
      coalesce(sum(advance_recovery_this), 0)::float AS recovered, count(*)::int AS n
    FROM con.certificates WHERE contract_id = $1 AND status = 'posted'`, [k.id]);
  const retReceived = Number((await one(tx, 'SELECT coalesce(sum(amount), 0) AS v FROM con.retention_receipts WHERE contract_id = $1', [k.id])).v);
  const open = await one(tx, `SELECT coalesce(sum(i.gross_total - coalesce((SELECT sum(amount) FROM fin.allocations a WHERE a.invoice_id = i.id), 0)), 0)::float AS v
    FROM con.certificates c JOIN fin.invoices i ON i.id = c.invoice_id WHERE c.contract_id = $1`, [k.id]);
  const advance = k.advance_payment_id ? Number((await one(tx, 'SELECT amount FROM fin.payments WHERE id = $1', [k.advance_payment_id])).amount) : 0;
  const subs = await one(tx, `SELECT coalesce(sum(s.value), 0)::float AS committed,
      coalesce(sum((SELECT coalesce(max(cumulative_work), 0) FROM con.sub_certificates x WHERE x.subcontract_id = s.id)), 0)::float AS certified,
      coalesce(sum((SELECT coalesce(sum(retention_this), 0) FROM con.sub_certificates x WHERE x.subcontract_id = s.id)
        - (SELECT coalesce(sum(amount), 0) FROM con.sub_retention_payments y WHERE y.subcontract_id = s.id)), 0)::float AS retention_held
    FROM con.subcontracts s WHERE s.contract_id = $1`, [k.id]);
  const actuals = await one(tx, `SELECT coalesce(sum(CASE WHEN a.type = 'revenue' THEN l.credit - l.debit END), 0)::float AS revenue,
      coalesce(sum(CASE WHEN a.type = 'expense' THEN l.debit - l.credit END), 0)::float AS cost
    FROM fin.journal_lines l JOIN fin.journals j ON j.id = l.journal_id AND j.status = 'posted' JOIN fin.accounts a ON a.id = l.account_id
    WHERE l.project_id = $1`, [k.project_id]);
  const defectsEnd = k.completion_date ? addMonths(iso(k.completion_date), k.defects_months) : null;
  return {
    originalValue: original, approvedVariations: roundMoney(value - original), pendingVariations: pending, value,
    certified: roundMoney(certs.certified), pctComplete: value ? roundMoney(certs.certified / value * 100) : 0, certificates: certs.n,
    retentionHeld: roundMoney(certs.retention - retReceived), retentionReceived: roundMoney(retReceived),
    advance: roundMoney(advance), advanceRecovered: roundMoney(certs.recovered), advanceToRecover: roundMoney(advance - certs.recovered),
    clientOwes: roundMoney(open.v),
    subcontracts: { committed: roundMoney(subs.committed), certified: roundMoney(subs.certified), retentionHeld: roundMoney(subs.retention_held) },
    revenue: roundMoney(actuals.revenue), cost: roundMoney(actuals.cost), margin: roundMoney(actuals.revenue - actuals.cost),
    defectsEnd,
  };
}

const iso = (d: Date | string) => (typeof d === 'string' ? d : d.toISOString().slice(0, 10));
function addMonths(date: string, months: number) {
  const d = new Date(`${date}T00:00:00Z`); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}

// --- Variations ------------------------------------------------------------------------------
export async function addVariation(tx: Tx, ctx: Ctx, contractId: string, input: { description: string; quantity: number; unit?: string; rate: number; clientRef?: string }) {
  const k = await contract(tx, contractId, true);
  await authorize(tx, ctx, 'con.manage', { unitId: k.company_id });
  if (k.status === 'closed') throw new ConflictError('the contract is closed');
  if (!(input.quantity > 0) || !input.rate) throw new ValidationError('a variation needs a quantity and a rate (negative for an omission)');
  const no = Number((await one(tx, 'SELECT coalesce(max(no), 0) + 1 AS n FROM con.variations WHERE contract_id = $1', [contractId])).n);
  return one(tx, `INSERT INTO con.variations (tenant_id, contract_id, no, description, quantity, unit, rate, amount, client_ref, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [contractId, no, input.description, input.quantity, input.unit || 'item', input.rate, lineAmount(input.quantity, input.rate), input.clientRef ?? null, ctx.userId]);
}

/** The client's decision. An approved variation becomes a BOQ line (VO-n) and can then be certified like any other. */
export async function decideVariation(tx: Tx, ctx: Ctx, variationId: string, approve: boolean) {
  const v = await one(tx, 'SELECT * FROM con.variations WHERE id = $1 FOR UPDATE', [variationId]);
  if (!v) throw new NotFoundError('variation');
  const k = await contract(tx, v.contract_id, true);
  await authorize(tx, ctx, 'con.manage', { unitId: k.company_id });
  if (v.status !== 'pending') throw new ConflictError(`the variation is already ${v.status}`);
  if (approve) {
    const value = await contractValue(tx, k.id);
    if (value + Number(v.amount) <= 0) throw new ValidationError('the omission is larger than the contract');
    const line = Number((await one(tx, 'SELECT max(line_no) + 1 AS n FROM con.boq_items WHERE contract_id = $1', [k.id])).n);
    // An omission (negative rate) is a line of negative value: certifying it reduces the work done to date.
    await tx.query(`INSERT INTO con.boq_items (tenant_id, contract_id, line_no, item_no, description, unit, quantity, rate, amount, variation_id)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9)`, [k.id, line, `VO-${v.no}`, v.description, v.unit, v.quantity, v.rate, v.amount, v.id]);
    await tx.query('UPDATE prj.projects SET contract_value = $2 WHERE id = $1', [k.project_id, roundMoney(value + Number(v.amount))]);
  }
  return one(tx, `UPDATE con.variations SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1 RETURNING *`, [v.id, approve ? 'approved' : 'rejected', ctx.userId]);
}

// --- Advance payment -------------------------------------------------------------------------
/** The client's advance (mobilisation) payment: received on account and recovered from each certificate in proportion to the work. */
export async function recordAdvance(tx: Tx, ctx: Ctx, contractId: string, input: { date: string; bankAccount: string; amount?: number; reference?: string }) {
  const k = await contract(tx, contractId, true);
  await authorize(tx, ctx, 'con.manage', { unitId: k.company_id });
  if (k.advance_payment_id) throw new ConflictError('the advance for this contract is already recorded');
  const value = await contractValue(tx, k.id);
  const amount = roundMoney(input.amount ?? value * Number(k.advance_pct) / 100);
  if (!(amount > 0)) throw new ValidationError('set the advance percentage on the contract, or enter the amount');
  if (amount > value * 0.5) throw new ValidationError('an advance of more than half the contract value is not taken here');
  await bankAccount(tx, k.company_id, input.bankAccount);
  const pay = await recordPayment(tx, ctx, { companyId: k.company_id, kind: 'receipt', partyId: k.customer_id, date: input.date, bankAccount: input.bankAccount,
    amount, reference: input.reference || `Advance payment, contract ${k.code}` });
  await tx.query('UPDATE con.contracts SET advance_payment_id = $2 WHERE id = $1', [k.id, pay.id]);
  return pay;
}

// --- Interim payment certificates ------------------------------------------------------------
export interface CertificateInput {
  date: string; periodTo: string; clientRef?: string;
  /** Work done to date on each BOQ line, as a quantity or a percentage; lines left out keep the last certificate's figure. */
  progress: Array<{ boqItemId: string; cumulativeQty?: number; cumulativePct?: number }>;
}

/** Measure the work done to date and work out the certificate. A draft can be measured again until it is posted. */
export async function draftCertificate(tx: Tx, ctx: Ctx, contractId: string, input: CertificateInput) {
  const k = await contract(tx, contractId, true);
  await authorize(tx, ctx, 'con.manage', { unitId: k.company_id });
  if (k.status === 'closed') throw new ConflictError('the contract is closed');
  const prev = await one(tx, `SELECT * FROM con.certificates WHERE contract_id = $1 AND status = 'posted' ORDER BY no DESC LIMIT 1`, [contractId]);
  if (prev && input.periodTo <= iso(prev.period_to)) throw new ValidationError(`the period must end after the last certificate's (${iso(prev.period_to)})`);
  const items = await many(tx, 'SELECT * FROM con.boq_items WHERE contract_id = $1 ORDER BY line_no', [contractId]);
  const prevLines = new Map((prev ? await many(tx, 'SELECT * FROM con.certificate_lines WHERE certificate_id = $1', [prev.id]) : []).map((l) => [l.boq_item_id, Number(l.cumulative_qty)]));
  const given = new Map<string, number>();
  for (const p of input.progress ?? []) {
    const it = items.find((i) => i.id === p.boqItemId);
    if (!it) throw new ValidationError('a progress line is not on this contract\'s BOQ');
    const q = p.cumulativeQty ?? (p.cumulativePct !== undefined ? Number(it.quantity) * p.cumulativePct / 100 : undefined);
    if (q === undefined || !(q >= 0)) throw new ValidationError(`item ${it.item_no}: enter the quantity or percentage done to date`);
    if (q > Number(it.quantity) + 0.0005) throw new ValidationError(`item ${it.item_no}: ${q} is more than the BOQ quantity ${Number(it.quantity)}; a remeasured overrun needs a variation`);
    given.set(it.id, Math.round(q * 1000) / 1000);
  }
  const lines = items.map((it) => {
    const qty = given.get(it.id) ?? prevLines.get(it.id) ?? 0;
    return { it, qty, amount: lineAmount(qty, Number(it.rate)) };
  });
  const cumulative = roundMoney(lines.reduce((s, l) => s + l.amount, 0));
  const previous = prev ? Number(prev.cumulative_work) : 0;
  const work = roundMoney(cumulative - previous);
  if (!(work > 0)) throw new ValidationError(`nothing to certify: work done to date ${cumulative} is not more than the ${previous} certified before`);
  const value = await contractValue(tx, contractId);
  let retCum = roundMoney(cumulative * Number(k.retention_pct) / 100);
  if (k.retention_cap_pct !== null) retCum = Math.min(retCum, roundMoney(value * Number(k.retention_cap_pct) / 100));
  const retPrev = prev ? Number(prev.retention_cumulative) : 0;
  const retention = Math.max(0, roundMoney(retCum - retPrev));
  let advCum = 0;
  if (k.advance_payment_id) {
    const adv = Number((await one(tx, 'SELECT amount FROM fin.payments WHERE id = $1', [k.advance_payment_id])).amount);
    advCum = cumulative >= value ? adv : Math.min(adv, roundMoney(cumulative / value * adv));
  }
  const advPrev = prev ? Number(prev.advance_recovery_cumulative) : 0;
  const recovery = Math.max(0, roundMoney(advCum - advPrev));
  const tax = roundMoney(work * await taxRate(tx, k.company_id, k.tax_code) / 100);
  const net = roundMoney(work + tax - retention - recovery);
  await tx.query(`DELETE FROM con.certificates WHERE contract_id = $1 AND status = 'draft'`, [contractId]);
  const no = (prev ? Number(prev.no) : 0) + 1;
  const cert = await one(tx, `INSERT INTO con.certificates (tenant_id, contract_id, no, date, period_to, cumulative_work, previous_work, work_this,
      retention_cumulative, retention_this, advance_recovery_cumulative, advance_recovery_this, tax, net_due, client_ref, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
    [contractId, no, input.date, input.periodTo, cumulative, previous, work, roundMoney(retPrev + retention), retention, roundMoney(advPrev + recovery), recovery, tax, net,
      input.clientRef ?? null, ctx.userId]);
  for (const l of lines) {
    if (l.qty === 0 && !prevLines.has(l.it.id)) continue;
    await tx.query(`INSERT INTO con.certificate_lines (tenant_id, certificate_id, boq_item_id, cumulative_qty, cumulative_amount) VALUES (app.tenant(), $1, $2, $3, $4)`,
      [cert.id, l.it.id, l.qty, l.amount]);
  }
  return getCertificate(tx, ctx, cert.id);
}

export async function getCertificate(tx: Tx, ctx: Ctx, id: string) {
  const c = await one(tx, 'SELECT * FROM con.certificates WHERE id = $1', [id]);
  if (!c) throw new NotFoundError('certificate');
  const k = await contract(tx, c.contract_id);
  await authorize(tx, ctx, 'con.manage', { unitId: k.company_id });
  const prevCert = await one(tx, `SELECT id FROM con.certificates WHERE contract_id = $1 AND status = 'posted' AND no < $2 ORDER BY no DESC LIMIT 1`, [k.id, c.no]);
  const lines = await many(tx, `SELECT b.item_no, b.description, b.unit, b.quantity::float, b.rate::float, b.amount::float, l.cumulative_qty::float, l.cumulative_amount::float,
      coalesce(p.cumulative_amount, 0)::float AS previous_amount
    FROM con.certificate_lines l JOIN con.boq_items b ON b.id = l.boq_item_id
    LEFT JOIN con.certificate_lines p ON p.boq_item_id = l.boq_item_id AND p.certificate_id = $2
    WHERE l.certificate_id = $1 ORDER BY b.line_no`, [id, prevCert?.id ?? null]);
  return { ...c, contract_code: k.code, contract_name: k.name, lines };
}

/** Issue the certificate: the invoice for the work, the retention kept back and the advance recovered. */
export async function postCertificate(tx: Tx, ctx: Ctx, id: string) {
  const c = await one(tx, 'SELECT * FROM con.certificates WHERE id = $1 FOR UPDATE', [id]);
  if (!c) throw new NotFoundError('certificate');
  if (c.status !== 'draft') throw new ConflictError('the certificate is already posted');
  const k = await contract(tx, c.contract_id, true);
  await authorize(tx, ctx, 'con.certify', { unitId: k.company_id, attrs: { amount: Number(c.work_this) } });
  const date = iso(c.date), periodTo = iso(c.period_to);
  const revenue = await ensureRoleAccount(tx, k.company_id, 'contract_revenue');
  const draft = await createInvoice(tx, ctx, { companyId: k.company_id, kind: 'sales_invoice', partyId: k.customer_id, date,
    lines: [{ description: `${k.name}: interim payment certificate ${c.no}, work done to ${periodTo} (${Number(c.cumulative_work).toFixed(2)} to date less ${Number(c.previous_work).toFixed(2)} certified before)`,
      quantity: 1, unitPrice: Number(c.work_this), taxCode: k.tax_code, account: revenue, projectId: k.project_id }],
    source: { type: 'con.certificate', id: c.id },
    notes: `Contract ${k.code}, IPC ${c.no}${c.client_ref ? ` (client ref ${c.client_ref})` : ''}. Retention ${Number(c.retention_this).toFixed(2)} and advance recovery ${Number(c.advance_recovery_this).toFixed(2)} are deducted from the amount payable.` });
  const inv = await postInvoice(tx, ctx, draft.id);
  let retPay = null;
  if (Number(c.retention_this) > 0) {
    await ensureRoleAccount(tx, k.company_id, 'retention_receivable');
    retPay = await settleWithAccount(tx, ctx, { invoiceId: inv.id, account: 'role:retention_receivable', amount: Number(c.retention_this), date,
      reference: `Retention ${Number(k.retention_pct)}% on IPC ${c.no}, contract ${k.code}` });
  }
  if (Number(c.advance_recovery_this) > 0) {
    await allocateAdvance(tx, ctx, { paymentId: k.advance_payment_id, invoiceId: inv.id, amount: Number(c.advance_recovery_this), date });
  }
  const net = await outstanding(tx, inv.id);
  await tx.query(`UPDATE con.certificates SET status = 'posted', invoice_id = $2, retention_payment_id = $3, tax = $4, net_due = $5 WHERE id = $1`,
    [c.id, inv.id, retPay?.id ?? null, Number(inv.tax_total), net]);
  return getCertificate(tx, ctx, c.id);
}

export async function deleteDraftCertificate(tx: Tx, ctx: Ctx, id: string) {
  const c = await one(tx, 'SELECT * FROM con.certificates WHERE id = $1', [id]);
  if (!c) throw new NotFoundError('certificate');
  const k = await contract(tx, c.contract_id);
  await authorize(tx, ctx, 'con.manage', { unitId: k.company_id });
  if (c.status !== 'draft') throw new ConflictError('a posted certificate stays; correct it with a credit note in Finance');
  await tx.query('DELETE FROM con.certificates WHERE id = $1', [id]);
  return { deleted: true };
}

// --- Retention, completion ------------------------------------------------------------------
export async function completeContract(tx: Tx, ctx: Ctx, contractId: string, date: string) {
  const k = await contract(tx, contractId, true);
  await authorize(tx, ctx, 'con.manage', { unitId: k.company_id });
  if (k.status !== 'active') throw new ConflictError(`the contract is already ${k.status}`);
  await tx.query(`UPDATE con.contracts SET status = 'completed', completion_date = $2 WHERE id = $1`, [k.id, date]);
  return getContract(tx, ctx, k.id);
}

/** Retention paid back by the client: Dr bank, Cr 1120 retention receivable. */
export async function receiveRetention(tx: Tx, ctx: Ctx, contractId: string, input: { date: string; bankAccount: string; amount: number; reference?: string }) {
  const k = await contract(tx, contractId, true);
  await authorize(tx, ctx, 'fin.payment.post', { unitId: k.company_id, attrs: { amount: input.amount, kind: 'receipt' } });
  const s = await summary(tx, k);
  const amount = roundMoney(input.amount);
  if (!(amount > 0) || amount > s.retentionHeld + 0.0005) throw new ValidationError(`the client holds ${s.retentionHeld.toFixed(2)} of retention on this contract`);
  const bank = await bankAccount(tx, k.company_id, input.bankAccount);
  const ref = input.reference || `Retention released, contract ${k.code}`;
  const rid = crypto.randomUUID();
  const j = await post(tx, ctx, { companyId: k.company_id, type: 'contract', date: input.date, memo: ref, source: { type: 'con.retention_receipt', id: rid },
    lines: [{ account: bank.id, debit: amount, description: ref }, { account: 'role:retention_receivable', credit: amount, partyId: k.customer_id, projectId: k.project_id, description: ref }] });
  return one(tx, `INSERT INTO con.retention_receipts (tenant_id, id, contract_id, date, amount, reference, journal_id, created_by) VALUES (app.tenant(), $7, $1, $2, $3, $4, $5, $6) RETURNING *`,
    [k.id, input.date, amount, ref, j.id, ctx.userId, rid]);
}

// --- Subcontracts ---------------------------------------------------------------------------
export async function createSubcontract(tx: Tx, ctx: Ctx, contractId: string, input: { code: string; description: string; supplierId: string; value: number;
  retentionPct?: number; taxCode: string; costAccount?: string }) {
  const k = await contract(tx, contractId);
  await authorize(tx, ctx, 'con.manage', { unitId: k.company_id });
  const sup = await one(tx, 'SELECT name, status, is_supplier FROM mdm.parties WHERE id = $1', [input.supplierId]);
  if (!sup?.is_supplier) throw new ValidationError('the subcontractor must be a supplier');
  if (sup.status !== 'active') throw new ValidationError(`${sup.name} is ${sup.status}`);
  await taxRate(tx, k.company_id, input.taxCode);
  const acc = await resolveAccount(tx, k.company_id, input.costAccount || '5020');
  if (acc.type !== 'expense') throw new ValidationError('the cost account must be an expense account');
  if (!(input.value > 0)) throw new ValidationError('the subcontract value must be positive');
  if (await one(tx, 'SELECT 1 FROM con.subcontracts WHERE company_id = $1 AND code = $2', [k.company_id, input.code])) throw new ConflictError(`subcontract ${input.code} already exists`);
  return one(tx, `INSERT INTO con.subcontracts (tenant_id, company_id, contract_id, code, description, supplier_id, value, retention_pct, tax_code, cost_account, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [k.company_id, k.id, input.code, input.description, input.supplierId, roundMoney(input.value), input.retentionPct ?? 10, input.taxCode, acc.code, ctx.userId]);
}

/** Certify a subcontractor's work to date (percentage complete): their invoice is posted to the project, less retention kept back. */
export async function certifySubcontract(tx: Tx, ctx: Ctx, subId: string, input: { date: string; cumulativePct: number; supplierRef?: string }) {
  const s = await one(tx, 'SELECT * FROM con.subcontracts WHERE id = $1 FOR UPDATE', [subId]);
  if (!s) throw new NotFoundError('subcontract');
  const k = await contract(tx, s.contract_id);
  await authorize(tx, ctx, 'con.certify', { unitId: s.company_id, attrs: { amount: Number(s.value) * input.cumulativePct / 100 } });
  if (s.status !== 'active') throw new ConflictError('the subcontract is completed');
  if (!(input.cumulativePct > 0 && input.cumulativePct <= 100)) throw new ValidationError('the percentage complete is between 0 and 100');
  const prev = await one(tx, 'SELECT * FROM con.sub_certificates WHERE subcontract_id = $1 ORDER BY no DESC LIMIT 1', [subId]);
  const cumulative = roundMoney(Number(s.value) * input.cumulativePct / 100);
  const previous = prev ? Number(prev.cumulative_work) : 0;
  const work = roundMoney(cumulative - previous);
  if (!(work > 0)) throw new ValidationError(`nothing to certify: ${input.cumulativePct}% is not more than the ${prev ? Number(prev.cumulative_pct) : 0}% certified before`);
  const retPrev = Number((await one(tx, 'SELECT coalesce(sum(retention_this), 0) AS v FROM con.sub_certificates WHERE subcontract_id = $1', [subId])).v);
  const retention = Math.max(0, roundMoney(roundMoney(cumulative * Number(s.retention_pct) / 100) - retPrev));
  const no = (prev ? Number(prev.no) : 0) + 1;
  const draft = await createInvoice(tx, ctx, { companyId: s.company_id, kind: 'purchase_invoice', partyId: s.supplier_id, date: input.date, supplierRef: input.supplierRef,
    lines: [{ description: `${s.description}: certificate ${no}, ${input.cumulativePct}% complete (${cumulative.toFixed(2)} to date less ${previous.toFixed(2)} before)`,
      quantity: 1, unitPrice: work, taxCode: s.tax_code, account: s.cost_account, projectId: k.project_id }],
    source: { type: 'con.subcontract', id: s.id }, notes: `Subcontract ${s.code} under contract ${k.code}` });
  const inv = await postInvoice(tx, ctx, draft.id);
  let retPay = null;
  if (retention > 0) {
    await ensureRoleAccount(tx, s.company_id, 'retention_payable');
    retPay = await settleWithAccount(tx, ctx, { invoiceId: inv.id, account: 'role:retention_payable', amount: retention, date: input.date,
      reference: `Retention ${Number(s.retention_pct)}% kept on certificate ${no}, subcontract ${s.code}` });
  }
  if (input.cumulativePct >= 100) await tx.query(`UPDATE con.subcontracts SET status = 'completed' WHERE id = $1`, [s.id]);
  return one(tx, `INSERT INTO con.sub_certificates (tenant_id, subcontract_id, no, date, cumulative_pct, cumulative_work, previous_work, work_this, retention_this,
      supplier_ref, invoice_id, retention_payment_id, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *, $13::text AS invoice_no`,
    [s.id, no, input.date, input.cumulativePct, cumulative, previous, work, retention, input.supplierRef ?? null, inv.id, retPay?.id ?? null, ctx.userId, inv.no]);
}

export async function listSubCertificates(tx: Tx, ctx: Ctx, subId: string) {
  const s = await one(tx, 'SELECT company_id FROM con.subcontracts WHERE id = $1', [subId]);
  if (!s) throw new NotFoundError('subcontract');
  await authorize(tx, ctx, 'con.manage', { unitId: s.company_id });
  return many(tx, `SELECT x.*, i.no AS invoice_no FROM con.sub_certificates x JOIN fin.invoices i ON i.id = x.invoice_id WHERE x.subcontract_id = $1 ORDER BY x.no`, [subId]);
}

/** Retention paid to a subcontractor: Dr 2060 retention payable, Cr bank. */
export async function paySubRetention(tx: Tx, ctx: Ctx, subId: string, input: { date: string; bankAccount: string; amount: number; reference?: string }) {
  const s = await one(tx, 'SELECT * FROM con.subcontracts WHERE id = $1 FOR UPDATE', [subId]);
  if (!s) throw new NotFoundError('subcontract');
  await authorize(tx, ctx, 'fin.payment.post', { unitId: s.company_id, attrs: { amount: input.amount, kind: 'payment' } });
  const held = Number((await one(tx, `SELECT (SELECT coalesce(sum(retention_this), 0) FROM con.sub_certificates WHERE subcontract_id = $1)
      - (SELECT coalesce(sum(amount), 0) FROM con.sub_retention_payments WHERE subcontract_id = $1) AS v`, [subId])).v);
  const amount = roundMoney(input.amount);
  if (!(amount > 0) || amount > held + 0.0005) throw new ValidationError(`${held.toFixed(2)} of retention is held for this subcontractor`);
  const bank = await bankAccount(tx, s.company_id, input.bankAccount);
  const k = await contract(tx, s.contract_id);
  const ref = input.reference || `Retention paid, subcontract ${s.code}`;
  const rid = crypto.randomUUID();
  const j = await post(tx, ctx, { companyId: s.company_id, type: 'contract', date: input.date, memo: ref, source: { type: 'con.sub_retention_payment', id: rid },
    lines: [{ account: 'role:retention_payable', debit: amount, partyId: s.supplier_id, projectId: k.project_id, description: ref }, { account: bank.id, credit: amount, description: ref }] });
  return one(tx, `INSERT INTO con.sub_retention_payments (tenant_id, id, subcontract_id, date, amount, reference, journal_id, created_by) VALUES (app.tenant(), $7, $1, $2, $3, $4, $5, $6) RETURNING *`,
    [s.id, input.date, amount, ref, j.id, ctx.userId, rid]);
}
