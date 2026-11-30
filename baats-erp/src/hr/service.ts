import { gccWpsFile } from './wps_gcc.ts';
import { fixed } from '../core/money.ts';
import { emit } from '../int/webhooks.ts';
import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Tx } from '../core/db.ts';
import { authorize } from '../iam/authz.ts';
import { insertDefinition, onWorkflowComplete, submit } from '../workflow/engine.ts';
import { company, post, resolveAccount, roundMoney, type PostingLine } from '../fin/ledger.ts';
import { companyPack, uaeGratuity, type EndReason } from '../fin/country.ts';
import { ensureRoleAccount } from '../fin/setup.ts';
import { annualisedWithholding, annualSlabWithholding, fiscalMonth, irelandPaye, parseUkTaxCode, ukPaye, ukTaxMonth } from './incometax.ts';
import { canadaMonth, checkProfile, franceNeutralRate, germanyMonth, usFederalMonth, usStateMonth } from './payroll_tax.ts';
import { normalizeIban } from '../fin/bankfiles.ts';

/**
 * HR and payroll. The country pack of the company decides the end-of-service rule,
 * social insurance (Saudi GOSI) and whether the UAE WPS file is produced.
 * UAE rules (BAATS Accounting):
 *   contracts      basic + housing + transport + other allowances, WPS details
 *   leave          requests approved by the line manager (or HR) through the workflow engine;
 *                  annual leave accrues monthly; unpaid leave reduces pay
 *   payroll        monthly run, pro-rated for joiners, leavers and unpaid leave;
 *                  Dr 5000 Salaries (per cost center) | Cr 2210 Salaries payable | Cr 1260 advance recovery
 *   gratuity       end-of-service benefit per UAE labour law, as BAATS eosb(): 21 days' basic per
 *                  year for the first 5 years, 30 days after, none before 1 year, capped at 24 months'
 *                  basic; daily wage = basic / 30. The provision is trued up with each payroll:
 *                  Dr 5920 | Cr 2500 for the change
 *   payment        Dr 2210 | Cr bank, with the WPS salary information file (SIF)
 * Saudi Arabia: end-of-service per Labor Law articles 84 and 85 on basic plus housing;
 *   GOSI from the company's contribution rules, by nationality, on basic plus housing up
 *   to the cap: the employee share is deducted from net pay, the employer share is
 *   Dr 5930 GOSI expense, and both are Cr 2220 GOSI payable.
 */

export const LEAVE_WORKFLOW = 'hr.leave.approval';
const DAY = 86_400_000;
const toDate = (s: string) => new Date(`${s}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const days = (from: string, to: string) => Math.round((toDate(to).getTime() - toDate(from).getTime()) / DAY);
const dstr = (v: Date | string | null) => (v === null ? null : typeof v === 'string' ? v : iso(v));

/** BAATS eosb(): UAE gratuity accrued at a date, from the join date and basic salary. */
export const gratuity = uaeGratuity;

/** The end-of-service benefit of a contract under its company's country rules. */
async function endOfService(tx: Tx, k: { company_id: string; employee_id: string; basic: unknown; housing: unknown; start_date: Date | string; nationality?: string | null },
  at: string, reason?: EndReason | null) {
  const pack = await companyPack(tx, k.company_id);
  const nationality = k.nationality !== undefined ? k.nationality
    : (await one(tx, 'SELECT nationality FROM org.employees WHERE id = $1', [k.employee_id]))?.nationality ?? null;
  return pack.endOfService({ basic: Number(k.basic), housing: Number(k.housing) }, dstr(k.start_date)!, at, reason, nationality === pack.country);
}

export interface ContractInput extends ContractTax {
  employeeId: string; companyId: string; startDate: string; endDate?: string; contractType?: 'limited' | 'unlimited';
  basic: number; housing?: number; transport?: number; otherAllowances?: number; currency?: string; annualLeaveDays?: number;
  wpsPersonId?: string; bankRoutingCode?: string; iban?: string;
}

/**
 * What income tax withholding needs from a contract: the UK tax code, the Irish
 * yearly tax credits and standard rate cut-off (from the Revenue Payroll
 * Notification), or the employee's withholding rate elsewhere; and pay and tax
 * this tax year from a previous employer (UK P45).
 */
export interface ContractTax {
  taxCode?: string | null; taxCredits?: number | null; rateCutOff?: number | null; withholdingPct?: number | null;
  previousPay?: number; previousTax?: number; previousUsc?: number;
  /** US Form W-4 and work state, Canadian province and TD1 claims, German tax class and church tax. */
  profile?: Record<string, unknown>;
}
/** Methods that work the tax out from a formula but still take a rate on the contract (US state, other provinces, an override). */
const RATE_TOO = ['rate', 'us_w4', 'ca_t4127', 'de_lohnsteuer', 'fr_pas'];

function checkContractTax(pack: Awaited<ReturnType<typeof companyPack>>, t: ContractTax): Record<string, unknown> | undefined {
  const method = pack.incomeTax?.method ?? 'none';
  const codes = pack.incomeTax?.codes;
  if (t.taxCode) {
    if ((method === 'annualised' || method === 'us_w4') && codes) {
      if (!codes.values[t.taxCode]) throw new ValidationError(`the ${codes.label} is one of ${Object.entries(codes.values).map(([k, v]) => `${k} (${v})`).join(', ')}`);
    } else if (method !== 'uk_paye') throw new ValidationError('tax codes are used by UK PAYE');
    else parseUkTaxCode(t.taxCode);
  }
  if ((t.taxCredits != null || t.rateCutOff != null) && method !== 'ie_paye') throw new ValidationError('tax credits and the rate cut-off are used by Irish PAYE');
  if (t.withholdingPct != null && !RATE_TOO.includes(method) && !(method === 'annualised' && pack.incomeTax?.extraRate)) throw new ValidationError(method === 'none' ? `${pack.name} has no income tax on pay` : 'this country works the tax out from the tax code or credits, not a rate');
  if (t.withholdingPct != null && !(t.withholdingPct >= 0 && t.withholdingPct <= 100)) throw new ValidationError('the withholding rate is 0 to 100 percent');
  if (t.previousUsc && method !== 'ie_paye') throw new ValidationError('USC applies to Irish payrolls');
  for (const k of ['taxCredits', 'rateCutOff', 'previousPay', 'previousUsc'] as const) if (t[k] != null && !(Number(t[k]) >= 0)) throw new ValidationError(`${k} cannot be negative`);
  return t.profile === undefined ? undefined : checkProfile(method, t.profile ?? {});
}

export async function createContract(tx: Tx, ctx: Ctx, input: ContractInput) {
  const emp = await one(tx, 'SELECT * FROM org.employees WHERE id = $1', [input.employeeId]);
  if (!emp) throw new ValidationError('unknown employee');
  await authorize(tx, ctx, 'hr.manage', { unitId: emp.unit_id });
  const c = await company(tx, input.companyId);
  if (input.wpsPersonId && !/^\d{14}$/.test(input.wpsPersonId)) throw new ValidationError('the WPS personal number has 14 digits');
  const pack = await companyPack(tx, input.companyId);
  if (pack.wps && input.bankRoutingCode && !/^\d{9}$/.test(input.bankRoutingCode)) throw new ValidationError('the bank routing code has 9 digits');
  if (input.iban && !pack.iban.re.test(input.iban.replace(/\s/g, ''))) throw new ValidationError(pack.iban.message);
  const profile = checkContractTax(pack, input);
  if (await one(tx, `SELECT 1 FROM hr.contracts WHERE employee_id = $1 AND status = 'active'`, [input.employeeId])) {
    throw new ConflictError('the employee already has an active contract; end it first');
  }
  const row = await one(tx, `INSERT INTO hr.contracts (tenant_id, employee_id, company_id, start_date, end_date, contract_type, basic, housing, transport,
      other_allowances, currency, annual_leave_days, wps_person_id, bank_routing_code, iban, tax_code, tax_credits, rate_cut_off, withholding_pct,
      previous_pay, previous_tax, previous_usc, tax_profile)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22) RETURNING *`,
    [input.employeeId, input.companyId, input.startDate, input.endDate ?? null, input.contractType ?? 'unlimited', input.basic,
      input.housing ?? 0, input.transport ?? 0, input.otherAllowances ?? 0, input.currency ?? c.base_currency, input.annualLeaveDays ?? 30,
      input.wpsPersonId ?? null, input.bankRoutingCode ?? null, input.iban?.replace(/\s/g, '') ?? null,
      input.taxCode ? input.taxCode.toUpperCase().trim() : null, input.taxCredits ?? null, input.rateCutOff ?? null, input.withholdingPct ?? null,
      input.previousPay ?? 0, input.previousTax ?? 0, input.previousUsc ?? 0, JSON.stringify(profile ?? {})]);
  if (!emp.hire_date) await tx.query('UPDATE org.employees SET hire_date = $2 WHERE id = $1', [emp.id, input.startDate]);
  return row;
}

/** Change a contract's tax details, as a new tax code, Revenue Payroll Notification or withholding rate arrives. Draft payrolls pick it up when run again. */
export async function setContractTax(tx: Tx, ctx: Ctx, contractId: string, t: ContractTax) {
  const k = await one(tx, 'SELECT k.*, e.unit_id FROM hr.contracts k JOIN org.employees e ON e.id = k.employee_id WHERE k.id = $1', [contractId]);
  if (!k) throw new NotFoundError('contract');
  await authorize(tx, ctx, 'hr.manage', { unitId: k.unit_id });
  const profile = checkContractTax(await companyPack(tx, k.company_id), t);
  const v = (key: keyof ContractTax, col: string) => (t[key] !== undefined ? t[key] : k[col]);
  return one(tx, `UPDATE hr.contracts SET tax_code = $2, tax_credits = $3, rate_cut_off = $4, withholding_pct = $5, previous_pay = $6, previous_tax = $7, previous_usc = $8,
                     tax_profile = $9
                   WHERE id = $1 RETURNING id, tax_code, tax_credits::float, rate_cut_off::float, withholding_pct::float, previous_pay::float, previous_tax::float, previous_usc::float, tax_profile`,
    [contractId, t.taxCode !== undefined ? (t.taxCode ? t.taxCode.toUpperCase().trim() : null) : k.tax_code, v('taxCredits', 'tax_credits'), v('rateCutOff', 'rate_cut_off'),
      v('withholdingPct', 'withholding_pct'), v('previousPay', 'previous_pay') ?? 0, v('previousTax', 'previous_tax') ?? 0, v('previousUsc', 'previous_usc') ?? 0,
      JSON.stringify(profile ?? k.tax_profile ?? {})]);
}

export const END_REASONS: EndReason[] = ['contract_end', 'termination', 'resignation', 'retirement', 'death', 'mutual'];

/** End employment: the last payroll pro-rates to this date and the final end-of-service benefit is shown. */
export async function endContract(tx: Tx, ctx: Ctx, contractId: string, endDate: string, reason: EndReason = 'termination') {
  const k = await one(tx, 'SELECT k.*, e.unit_id FROM hr.contracts k JOIN org.employees e ON e.id = k.employee_id WHERE k.id = $1', [contractId]);
  if (!k) throw new NotFoundError('contract');
  await authorize(tx, ctx, 'hr.manage', { unitId: k.unit_id });
  if (k.status !== 'active') throw new ConflictError('the contract has already ended');
  if (endDate < dstr(k.start_date)!) throw new ValidationError('the end date is before the start date');
  if (!END_REASONS.includes(reason)) throw new ValidationError(`the reason is one of ${END_REASONS.join(', ')}`);
  await tx.query(`UPDATE hr.contracts SET status = 'ended', end_date = $2, end_reason = $3 WHERE id = $1`, [contractId, endDate, reason]);
  await tx.query(`UPDATE org.employees SET status = 'terminated' WHERE id = $1`, [k.employee_id]);
  return { contractId, endDate, reason, finalGratuity: await endOfService(tx, k, endDate, reason) };
}

export async function listContracts(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'hr.manage', { unitId: companyId });
  return many(tx, `SELECT k.*, e.employee_no, e.first_name || ' ' || e.last_name AS employee_name, u.name AS unit_name,
                          (k.basic + k.housing + k.transport + k.other_allowances)::float AS monthly_total
                     FROM hr.contracts k JOIN org.employees e ON e.id = k.employee_id JOIN org.units u ON u.id = e.unit_id
                    WHERE k.company_id = $1 ORDER BY k.status, e.employee_no`, [companyId]);
}

// --- Leave ---------------------------------------------------------------------------

async function ensureLeaveWorkflow(tx: Tx) {
  if (!(await one(tx, 'SELECT 1 FROM iam.roles WHERE code = $1', ['HR_MANAGER']))) {
    await tx.query(`INSERT INTO iam.roles (tenant_id, code, name, is_system) VALUES (app.tenant(), 'HR_MANAGER', 'HR manager', true)`);
  }
  if (!(await one(tx, 'SELECT 1 FROM wf.definitions WHERE code = $1', [LEAVE_WORKFLOW]))) {
    await insertDefinition(tx, {
      code: LEAVE_WORKFLOW, name: 'Leave approval', entityType: 'hr.leave',
      definition: { steps: [{ key: 'manager', name: 'Line manager or HR', dueHours: 48,
        approvers: [{ type: 'reporting_manager' }, { type: 'role', role: 'HR_MANAGER' }, { type: 'role', role: 'TENANT_ADMIN' }],
        escalateTo: [{ type: 'role', role: 'HR_MANAGER' }] }] },
    });
  }
}

/** Annual leave earned to a date (monthly accrual from the contract start) less leave approved or pending. */
export async function leaveBalance(tx: Tx, ctx: Ctx, employeeId: string, asOf: string) {
  const emp = await one(tx, 'SELECT * FROM org.employees WHERE id = $1', [employeeId]);
  if (!emp) throw new NotFoundError('employee');
  const self = await one(tx, 'SELECT 1 FROM iam.users WHERE id = $1 AND employee_id = $2', [ctx.userId, employeeId]);
  if (!self) await authorize(tx, ctx, 'hr.manage', { unitId: emp.unit_id });
  const k = await one(tx, `SELECT * FROM hr.contracts WHERE employee_id = $1 AND status = 'active'`, [employeeId]);
  if (!k) return { employeeId, entitled: 0, taken: 0, balance: 0, note: 'no active contract' };
  const start = dstr(k.start_date)!;
  const months = asOf < start ? 0 : (toDate(asOf).getUTCFullYear() - toDate(start).getUTCFullYear()) * 12
    + toDate(asOf).getUTCMonth() - toDate(start).getUTCMonth() - (toDate(asOf).getUTCDate() < toDate(start).getUTCDate() ? 1 : 0);
  const entitled = Math.round(months * k.annual_leave_days / 12 * 10) / 10;
  const t = await one(tx, `SELECT coalesce(sum(days), 0)::float AS d FROM hr.leave_requests
                            WHERE employee_id = $1 AND leave_type = 'annual' AND status IN ('approved','pending_approval') AND date_from >= $2`, [employeeId, start]);
  return { employeeId, entitled, taken: t.d, balance: Math.round((entitled - t.d) * 10) / 10 };
}

export async function requestLeave(tx: Tx, ctx: Ctx, input: { employeeId: string; leaveType: string; dateFrom: string; dateTo: string; reason?: string }) {
  const emp = await one(tx, 'SELECT * FROM org.employees WHERE id = $1', [input.employeeId]);
  if (!emp) throw new ValidationError('unknown employee');
  const self = await one(tx, 'SELECT 1 FROM iam.users WHERE id = $1 AND employee_id = $2', [ctx.userId, input.employeeId]);
  if (!self) await authorize(tx, ctx, 'hr.manage', { unitId: emp.unit_id });
  if (input.dateTo < input.dateFrom) throw new ValidationError('the leave ends before it starts');
  const n = days(input.dateFrom, input.dateTo) + 1;
  const overlap = await one(tx, `SELECT 1 FROM hr.leave_requests WHERE employee_id = $1 AND status IN ('approved','pending_approval')
                                   AND date_from <= $3 AND date_to >= $2`, [input.employeeId, input.dateFrom, input.dateTo]);
  if (overlap) throw new ConflictError('the employee already has leave in these dates');
  if (input.leaveType === 'annual') {
    const b = await leaveBalance(tx, ctx, input.employeeId, input.dateTo);
    if (n > b.balance + 1e-9) throw new ValidationError(`not enough annual leave: ${n} days asked, ${b.balance} available`);
  }
  await ensureLeaveWorkflow(tx);
  const r = await one(tx, `INSERT INTO hr.leave_requests (tenant_id, employee_id, leave_type, date_from, date_to, days, reason, requested_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [input.employeeId, input.leaveType, input.dateFrom, input.dateTo, n, input.reason ?? null, ctx.userId]);
  const inst = await submit(tx, ctx, { code: LEAVE_WORKFLOW, entityType: 'hr.leave', entityId: r.id, subjectUnitId: emp.unit_id,
    payload: { leave_type: input.leaveType, days: n, date_from: input.dateFrom, date_to: input.dateTo, employee: `${emp.first_name} ${emp.last_name}` } });
  return { ...r, workflowInstanceId: inst.id };
}

onWorkflowComplete('hr.leave', async (tx, inst) => {
  const approved = inst.status === 'approved';
  await tx.query(`UPDATE hr.leave_requests SET status = $2 WHERE id = $1 AND status = 'pending_approval'`, [inst.entity_id, approved ? 'approved' : 'rejected']);
  if (approved) {
    const r = await one(tx, `SELECT r.*, e.employee_no, k.company_id FROM hr.leave_requests r JOIN org.employees e ON e.id = r.employee_id
                              LEFT JOIN hr.contracts k ON k.employee_id = r.employee_id AND k.status = 'active' WHERE r.id = $1`, [inst.entity_id]);
    if (r) await emit(tx, 'leave.approved', r.company_id ?? null, { leave_id: r.id, employee_no: r.employee_no, leave_type: r.leave_type,
      from: dstr(r.date_from), to: dstr(r.date_to), days: Number(r.days) });
  }
});

export async function listLeave(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'hr.manage', { unitId: companyId });
  return many(tx, `SELECT r.*, e.employee_no, e.first_name || ' ' || e.last_name AS employee_name FROM hr.leave_requests r
                     JOIN org.employees e ON e.id = r.employee_id
                    WHERE EXISTS (SELECT 1 FROM hr.contracts k WHERE k.employee_id = e.id AND k.company_id = $1)
                    ORDER BY r.date_from DESC`, [companyId]);
}

// --- Payroll -------------------------------------------------------------------------

function periodBounds(period: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new ValidationError('the payroll period is YYYY-MM');
  const [y, m] = period.split('-').map(Number);
  const from = `${period}-01`;
  const to = iso(new Date(Date.UTC(y, m, 0)));
  return { from, to, daysInPeriod: Number(to.slice(8)) };
}

/** Prepare (or recalculate) the draft payroll for a month. inputs add variable pay or deductions. */
export async function runPayroll(tx: Tx, ctx: Ctx, input: { companyId: string; period: string; inputs?: { employeeId: string; additions?: number; deductions?: number }[] }) {
  await authorize(tx, ctx, 'hr.payroll.run', { unitId: input.companyId });
  await company(tx, input.companyId);
  const { from, to, daysInPeriod } = periodBounds(input.period);
  const existing = await one(tx, 'SELECT * FROM hr.payroll_runs WHERE company_id = $1 AND period = $2 FOR UPDATE', [input.companyId, input.period]);
  if (existing && existing.status !== 'draft') throw new ConflictError(`payroll for ${input.period} is already ${existing.status}`);
  if (existing) await tx.query('DELETE FROM hr.payroll_runs WHERE id = $1', [existing.id]);
  const run = await one(tx, `INSERT INTO hr.payroll_runs (tenant_id, company_id, period, created_by) VALUES (app.tenant(), $1, $2, $3) RETURNING *`,
    [input.companyId, input.period, ctx.userId]);

  const rules = await many(tx, `SELECT * FROM hr.contribution_rules WHERE company_id = $1 AND active ORDER BY code`, [input.companyId]);
  const country = (await company(tx, input.companyId)).country_code;
  const contracts = await many(tx, `SELECT k.*, e.unit_id, e.nationality, e.employee_no FROM hr.contracts k JOIN org.employees e ON e.id = k.employee_id
                                     WHERE k.company_id = $1 AND k.start_date <= $3 AND (k.end_date IS NULL OR k.end_date >= $2)
                                     ORDER BY e.employee_no`, [input.companyId, from, to]);
  if (!contracts.length) throw new ValidationError('no employment contracts in this company for the period');
  const extras = new Map((input.inputs ?? []).map((i) => [i.employeeId, i]));
  let gross = 0, ded = 0, net = 0, eeTotal = 0, erTotal = 0, taxTotal = 0;
  const pack = await companyPack(tx, input.companyId);
  const method = pack.incomeTax?.method ?? 'none';
  const needs = contracts.filter((k) => (method === 'uk_paye' && !k.tax_code) || (method === 'ie_paye' && (k.tax_credits === null || k.rate_cut_off === null))
    || (method === 'rate' && k.withholding_pct === null)
    || (method === 'ca_t4127' && k.withholding_pct === null && !k.tax_profile?.province)
    || (method === 'de_lohnsteuer' && k.withholding_pct === null && !k.tax_profile?.taxClass)).map((k) => k.employee_no);
  if (needs.length) {
    const what = method === 'uk_paye' ? 'tax code' : method === 'ie_paye' ? 'tax credits and rate cut-off from the Revenue Payroll Notification'
      : method === 'ca_t4127' ? 'province of employment (or a combined withholding rate)' : method === 'de_lohnsteuer' ? 'tax class from ELStAM (or a withholding rate)' : 'income tax withholding rate';
    throw new ValidationError(`set the ${what} of ${needs.join(', ')} (contract tax details)`);
  }
  const unknownNationality = rules.some((r) => r.applies_to !== 'all') ? contracts.filter((k) => !k.nationality).map((k) => k.employee_no) : [];
  if (unknownNationality.length) throw new ValidationError(`set the nationality of ${unknownNationality.join(', ')}; social insurance depends on it`);
  for (const k of contracts) {
    const start = dstr(k.start_date)! > from ? dstr(k.start_date)! : from;
    const end = k.end_date && dstr(k.end_date)! < to ? dstr(k.end_date)! : to;
    const employed = days(start, end) + 1;
    const unpaid = await one(tx, `SELECT coalesce(sum(greatest(0, least(date_to, $3::date) - greatest(date_from, $2::date) + 1)), 0)::float AS d
                                    FROM hr.leave_requests WHERE employee_id = $1 AND leave_type = 'unpaid' AND status = 'approved'
                                     AND date_from <= $3 AND date_to >= $2`, [k.employee_id, start, end]);
    const paidDays = Math.max(0, employed - unpaid.d);
    const share = paidDays / daysInPeriod;
    const basic = roundMoney(Number(k.basic) * share);
    const allowances = roundMoney((Number(k.housing) + Number(k.transport) + Number(k.other_allowances)) * share);
    const x = extras.get(k.employee_id);
    const additions = roundMoney(x?.additions ?? 0), deductions = roundMoney(x?.deductions ?? 0);
    const g = roundMoney(basic + allowances + additions);
    // Social insurance on the contractual base, pro-rated like pay, up to the monthly cap.
    const contributions = [];
    let ytdCache: Map<string, number> | null = null;
    const yearEarnings = async () => (ytdCache ??= await contributionEarnings(tx, input.companyId, k.employee_id, contributionYearFrom(input.period, pack.incomeTax?.yearStartMonth ?? 1), input.period));
    for (const r of rules) {
      const national = k.nationality === country;
      if (r.applies_to === 'nationals' && !national) continue;
      if (r.applies_to === 'non_nationals' && national) continue;
      const full = r.base === 'basic' ? Number(k.basic) : r.base === 'basic_housing' ? Number(k.basic) + Number(k.housing)
        : Number(k.basic) + Number(k.housing) + Number(k.transport) + Number(k.other_allowances);
      // Some schemes cover only employees paid up to a ceiling (India's ESI), judged on the contract's monthly gross.
      const contractGross = Number(k.basic) + Number(k.housing) + Number(k.transport) + Number(k.other_allowances);
      if (r.eligible_up_to !== null && contractGross > Number(r.eligible_up_to)) continue;
      const capped = Math.min(full, r.monthly_cap === null ? Infinity : Number(r.monthly_cap));
      const earnings = roundMoney(capped * share);
      let base = roundMoney(Math.max(0, capped - (r.monthly_threshold === null ? 0 : Number(r.monthly_threshold))) * share);
      // Yearly limits (US Social Security wage base, FUTA, CPP, EI, ACC): only the part of this month's earnings
      // that brings the year's total between the yearly threshold and the yearly cap is charged.
      if (r.annual_cap !== null || r.annual_threshold !== null) {
        const ytd = (await yearEarnings()).get(r.code) ?? 0;
        const lo = r.annual_threshold === null ? 0 : Number(r.annual_threshold), hi = r.annual_cap === null ? Infinity : Number(r.annual_cap);
        const clamp = (x: number) => Math.min(Math.max(x, lo), hi);
        base = roundMoney(Math.max(0, clamp(ytd + earnings) - clamp(ytd) - (r.monthly_threshold === null ? 0 : Number(r.monthly_threshold)) * share));
      }
      // Some employer rates step up with service (Bahrain's leaving indemnity after three years).
      const served = days(dstr(k.start_date)!, to) / 365.25;
      const employerPct = r.after_years !== null && served >= Number(r.after_years) ? Number(r.employer_pct_after) : Number(r.employer_pct);
      const employee = roundMoney(base * Number(r.employee_pct) / 100), employer = roundMoney(base * employerPct / 100);
      if (employee || employer || r.annual_cap !== null || r.annual_threshold !== null) contributions.push({ code: r.code, name: r.name, earnings, base, employee, employer, preTax: r.pre_tax === true });
    }
    const ee = roundMoney(contributions.reduce((x, c) => x + c.employee, 0)), er = roundMoney(contributions.reduce((x, c) => x + c.employer, 0));
    const taxablePay = roundMoney(g - contributions.filter((c) => c.preTax).reduce((x, c) => x + c.employee, 0));
    const taxes = await incomeTaxFor(tx, pack, input.companyId, input.period, k, taxablePay, contributions);
    const tax = roundMoney(taxes.reduce((x, t) => x + t.amount, 0));
    const n = roundMoney(g - deductions - ee - tax);
    if (n < 0) throw new ValidationError(`deductions for employee ${k.employee_no} exceed the month's pay`);
    const grat = await endOfService(tx, k, end);
    await tx.query(`INSERT INTO hr.payslips (tenant_id, run_id, employee_id, contract_id, unit_id, days_in_period, paid_days, unpaid_leave_days,
        basic, allowances, additions, deductions, gross, net, gratuity_balance, employee_contributions, employer_contributions, contributions,
        taxable_pay, income_tax, taxes)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
      [run.id, k.employee_id, k.id, k.unit_id, daysInPeriod, paidDays, unpaid.d, basic, allowances, additions, deductions, g, n, grat, ee, er, JSON.stringify(contributions),
        method === 'none' ? 0 : taxablePay, tax, JSON.stringify(taxes)]);
    gross += g; ded += deductions; net += n; eeTotal += ee; erTotal += er; taxTotal += tax;
  }
  for (const id of extras.keys()) {
    if (!contracts.some((k) => k.employee_id === id)) throw new ValidationError(`employee ${id} has no contract in this payroll`);
  }
  await tx.query(`UPDATE hr.payroll_runs SET gross_total = $2, deductions_total = $3, net_total = $4,
      employee_contributions_total = $5, employer_contributions_total = $6, income_tax_total = $7 WHERE id = $1`,
    [run.id, roundMoney(gross), roundMoney(ded), roundMoney(net), roundMoney(eeTotal), roundMoney(erTotal), roundMoney(taxTotal)]);
  return getPayroll(tx, ctx, run.id);
}

/** The first period of the year that yearly contribution limits count over. */
function contributionYearFrom(period: string, startMonth: number) {
  const [y, m] = period.split('-').map(Number);
  return `${m >= startMonth ? y : y - 1}-${String(startMonth).padStart(2, '0')}`;
}

/** Earnings already counted this year under each contribution rule (payslips before this run's period). */
async function contributionEarnings(tx: Tx, companyId: string, employeeId: string, fromPeriod: string, beforePeriod: string): Promise<Map<string, number>> {
  const rows = await many(tx, `SELECT x->>'code' AS code, sum(coalesce((x->>'earnings')::numeric, (x->>'base')::numeric))::float AS e
                                 FROM hr.payslips s JOIN hr.payroll_runs r ON r.id = s.run_id, jsonb_array_elements(s.contributions) x
                                WHERE r.company_id = $1 AND s.employee_id = $2 AND r.period >= $3 AND r.period < $4 GROUP BY 1`,
    [companyId, employeeId, fromPeriod, beforePeriod]);
  return new Map(rows.map((r) => [r.code, r.e]));
}

/** Earlier taxable pay and tax of an employee in this company between two periods (this run's own payslips are gone by now). */
async function earlier(tx: Tx, companyId: string, employeeId: string, fromPeriod: string, beforePeriod: string) {
  return one(tx, `SELECT coalesce(sum(s.taxable_pay), 0)::float AS pay,
                         coalesce(sum((SELECT sum((x->>'amount')::numeric) FROM jsonb_array_elements(s.taxes) x WHERE x->>'code' IN ('PAYE', 'TDS'))), 0)::float AS paye,
                         coalesce(sum((SELECT sum((x->>'amount')::numeric) FROM jsonb_array_elements(s.taxes) x WHERE x->>'code' = 'USC')), 0)::float AS usc
                    FROM hr.payslips s JOIN hr.payroll_runs r ON r.id = s.run_id
                   WHERE r.company_id = $1 AND s.employee_id = $2 AND r.period >= $3 AND r.period < $4`, [companyId, employeeId, fromPeriod, beforePeriod]);
}

/**
 * Pay and tax brought forward on the contract (a P45 from a previous employer, or what an earlier
 * payroll system paid this tax year) count in the first tax year BAATS pays the employee: the
 * year with no payslips before it.
 */
async function broughtForward(tx: Tx, companyId: string, employeeId: string, yearFrom: string): Promise<boolean> {
  return !(await one(tx, `SELECT 1 FROM hr.payslips s JOIN hr.payroll_runs r ON r.id = s.run_id
                           WHERE r.company_id = $1 AND s.employee_id = $2 AND r.period < $3 LIMIT 1`, [companyId, employeeId, yearFrom]));
}

/** Income tax on a month's taxable pay under the country's method; each tax is a line on the payslip. */
async function incomeTaxFor(tx: Tx, pack: Awaited<ReturnType<typeof companyPack>>, companyId: string, period: string, k: Record<string, any>, pay: number,
  contributions: { code: string; employee: number }[] = []): Promise<{ code: string; name: string; amount: number }[]> {
  const method = pack.incomeTax?.method ?? 'none';
  if (method === 'none') return [];
  const p = (k.tax_profile ?? {}) as Record<string, any>;
  const rate = k.withholding_pct === null ? null : Number(k.withholding_pct);
  const ee = (code: string) => contributions.filter((c) => c.code === code).reduce((x, c) => x + c.employee, 0);
  if (method === 'us_w4') {
    const status = k.tax_code ?? pack.incomeTax!.codes!.default;
    const w4 = { multipleJobs: p.multipleJobs, dependents: p.dependents, otherIncome: p.otherIncome, deductions: p.deductions, extra: p.extra };
    const steps = [p.multipleJobs ? 'step 2 checked' : '', p.dependents ? `step 3 ${p.dependents}` : '', p.otherIncome || p.deductions ? 'step 4' : '', p.extra ? `extra ${p.extra}` : ''].filter(Boolean);
    const out = [{ code: 'TAX', name: `Federal income tax (filing status ${status}${steps.length ? ', ' + steps.join(', ') : ''})`, amount: usFederalMonth(pay, status, w4) }];
    // The employee's own state rate wins (local taxes, states not calculated); otherwise the work state's formula.
    if (rate !== null && rate > 0) out.push({ code: 'STATE', name: `State income tax at ${rate}%`, amount: roundMoney(pay * rate / 100) });
    else if (p.state) { const s = usStateMonth(p.state, pay, status, Number(p.stateAllowances ?? 0)); if (s.amount) out.push({ code: 'STATE', ...s }); }
    return out;
  }
  if (method === 'ca_t4127') {
    if (rate !== null) return [{ code: 'WHT', name: `Federal and provincial income tax at ${rate}%`, amount: roundMoney(pay * rate / 100) }];
    const c = canadaMonth(pay, p.province, { federalClaim: p.federalClaim, provincialClaim: p.provincialClaim, cpp: ee('CPP'), cpp2: ee('CPP2'), ei: ee('EI') });
    return [{ code: 'FED', name: 'Federal income tax', amount: c.federal }, { code: 'PROV', name: `${c.name} income tax`, amount: c.provincial }];
  }
  if (method === 'de_lohnsteuer') {
    if (rate !== null) return [{ code: 'WHT', name: `Lohnsteuer at ${rate}%`, amount: roundMoney(pay * rate / 100) }];
    const social = ee('DE_RV') + ee('DE_AV') + ee('DE_KV') + ee('DE_PV');
    const d = germanyMonth(pay, { taxClass: Number(p.taxClass), church: p.church, state: p.state, social });
    return [{ code: 'LST', name: `Lohnsteuer (Steuerklasse ${p.taxClass})`, amount: d.lohnsteuer }, { code: 'SOLI', name: 'Solidaritätszuschlag', amount: d.soli },
      ...(p.church ? [{ code: 'KIST', name: 'Kirchensteuer', amount: d.church }] : [])];
  }
  if (method === 'fr_pas') {
    const r = rate ?? franceNeutralRate(pay);
    return [{ code: 'PAS', name: rate !== null ? `Prélèvement à la source at the DGFiP rate ${r}%` : `Prélèvement à la source at the neutral rate ${r}%`, amount: roundMoney(pay * r / 100) }];
  }
  if (method === 'annualised') {
    const rule = pack.incomeTax!;
    const code = k.tax_code ?? rule.codes!.default;
    const out = [{ code: 'TAX', name: `${rule.codes!.label === 'filing status' ? 'Federal income tax' : 'PAYE income tax'} (${rule.codes!.label} ${code})`,
      amount: annualisedWithholding(rule.annualTax!, pay, code) }];
    if (rule.extraRate && k.withholding_pct !== null && Number(k.withholding_pct) > 0) out.push({ code: 'STATE', name: `${rule.extraRate} at ${Number(k.withholding_pct)}%`, amount: roundMoney(pay * Number(k.withholding_pct) / 100) });
    return out;
  }
  if (method === 'annual_slab') {
    const rule = pack.incomeTax!;
    const fm = fiscalMonth(period, rule.yearStartMonth!);
    // The months left in the tax year after this one, or to the end of a fixed-term contract if sooner.
    let left = 12 - fm.month;
    if (k.end_date) {
      const end = dstr(k.end_date)!.slice(0, 7);
      if (end < fm.yearTo) {
        const [ey, em] = end.split('-').map(Number), [py, pm] = period.split('-').map(Number);
        left = Math.max(0, (ey - py) * 12 + em - pm);
      }
    }
    const prior = await earlier(tx, companyId, k.employee_id, fm.yearFrom, period);
    const bf = await broughtForward(tx, companyId, k.employee_id, fm.yearFrom);
    const regular = Number(k.basic) + Number(k.housing) + Number(k.transport) + Number(k.other_allowances);
    const r = annualSlabWithholding((y) => rule.annualTax!(y, ''), pay, regular, left, prior.pay + (bf ? Number(k.previous_pay) : 0), prior.paye + (bf ? Number(k.previous_tax) : 0));
    const law = pack.country === 'IN' ? 'TDS on salary (section 192)' : 'Income tax deducted from salary (section 149)';
    return [{ code: 'TDS', name: `${law}: estimated year's salary ${r.projected.toLocaleString('en')}, year's tax ${r.yearTax.toLocaleString('en')}`, amount: r.tax }];
  }
  if (method === 'rate') return [{ code: 'WHT', name: 'Income tax withheld', amount: roundMoney(pay * Number(k.withholding_pct) / 100) }];
  if (method === 'uk_paye') {
    const tm = ukTaxMonth(period);
    const prior = await earlier(tx, companyId, k.employee_id, tm.yearFrom, period);
    const p45 = await broughtForward(tx, companyId, k.employee_id, tm.yearFrom);
    const payToDate = prior.pay + (p45 ? Number(k.previous_pay) : 0), taxToDate = prior.paye + (p45 ? Number(k.previous_tax) : 0);
    return [{ code: 'PAYE', name: `PAYE income tax (code ${k.tax_code}, month ${tm.month})`, amount: ukPaye(k.tax_code, tm.month, pay, payToDate, taxToDate) }];
  }
  const year = period.slice(0, 4), month = Number(period.slice(5, 7));
  const prior = await earlier(tx, companyId, k.employee_id, `${year}-01`, period);
  const started = await broughtForward(tx, companyId, k.employee_id, `${year}-01`);
  const yearly = (Number(k.basic) + Number(k.housing) + Number(k.transport) + Number(k.other_allowances)) * 12;
  const r = irelandPaye(month, pay, prior.pay + (started ? Number(k.previous_pay) : 0), prior.paye + (started ? Number(k.previous_tax) : 0),
    prior.usc + (started ? Number(k.previous_usc) : 0),
    { credits: Number(k.tax_credits), cutOff: Number(k.rate_cut_off) }, yearly);
  return [{ code: 'PAYE', name: 'PAYE income tax', amount: r.paye }, { code: 'USC', name: 'Universal Social Charge', amount: r.usc }];
}

export async function getPayroll(tx: Tx, ctx: Ctx, runId: string) {
  const run = await one(tx, 'SELECT * FROM hr.payroll_runs WHERE id = $1', [runId]);
  if (!run) throw new NotFoundError('payroll run');
  await authorize(tx, ctx, 'hr.payroll.run', { unitId: run.company_id });
  const payslips = await many(tx, `SELECT s.*, e.employee_no, e.first_name || ' ' || e.last_name AS employee_name, u.name AS unit_name
                                     FROM hr.payslips s JOIN org.employees e ON e.id = s.employee_id JOIN org.units u ON u.id = s.unit_id
                                    WHERE s.run_id = $1 ORDER BY e.employee_no`, [runId]);
  return { ...run, payslips };
}

export async function listPayrolls(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'hr.payroll.run', { unitId: companyId });
  return many(tx, 'SELECT * FROM hr.payroll_runs WHERE company_id = $1 ORDER BY period DESC', [companyId]);
}

async function provisionBalance(tx: Tx, companyId: string): Promise<number> {
  const r = await one(tx, `SELECT coalesce(sum(l.credit - l.debit), 0)::float AS b FROM fin.journal_lines l
                             JOIN fin.journals j ON j.id = l.journal_id JOIN fin.accounts a ON a.id = l.account_id
                            WHERE j.company_id = $1 AND j.status = 'posted' AND a.system_role = 'eosb_provision'`, [companyId]);
  return roundMoney(r.b);
}

/** Post the payroll and true up the gratuity provision to what the payslips show. */
export async function postPayroll(tx: Tx, ctx: Ctx, runId: string, date?: string) {
  const run = await one(tx, 'SELECT * FROM hr.payroll_runs WHERE id = $1 FOR UPDATE', [runId]);
  if (!run) throw new NotFoundError('payroll run');
  await authorize(tx, ctx, 'hr.payroll.run', { unitId: run.company_id, attrs: { amount: Number(run.gross_total) } });
  if (run.status !== 'draft') throw new ConflictError(`the payroll is already ${run.status}`);
  const on = date ?? periodBounds(run.period).to;
  const byUnit = await many(tx, `SELECT unit_id, sum(gross)::float AS gross FROM hr.payslips WHERE run_id = $1 GROUP BY unit_id`, [runId]);
  const lines: PostingLine[] = byUnit.filter((u) => u.gross > 0).map((u) => ({ account: 'role:salaries', debit: roundMoney(u.gross), unitId: u.unit_id, description: `Payroll ${run.period}` }));
  lines.push({ account: 'role:salaries_payable', credit: Number(run.net_total), description: `Net pay ${run.period}` });
  if (Number(run.deductions_total) > 0) lines.push({ account: 'role:employee_advances', credit: Number(run.deductions_total), description: 'Recovered from salaries' });
  const ee = Number(run.employee_contributions_total), er = Number(run.employer_contributions_total);
  if (ee > 0 || er > 0) {
    const payable = await ensureRoleAccount(tx, run.company_id, 'social_insurance_payable');
    if (er > 0) {
      const expense = await ensureRoleAccount(tx, run.company_id, 'social_insurance_expense');
      const erByUnit = await many(tx, `SELECT unit_id, sum(employer_contributions)::float AS er FROM hr.payslips WHERE run_id = $1 GROUP BY unit_id`, [runId]);
      for (const u of erByUnit) if (u.er > 0) lines.push({ account: expense, debit: roundMoney(u.er), unitId: u.unit_id, description: `Employer social insurance ${run.period}` });
    }
    lines.push({ account: payable, credit: roundMoney(ee + er), description: `Social insurance ${run.period} (employees ${fixed(ee)}, employer ${fixed(er)})` });
  }
  const it = Number(run.income_tax_total);
  if (it !== 0) {
    const withheld = await ensureRoleAccount(tx, run.company_id, 'income_tax_withheld');
    lines.push({ account: withheld, ...(it > 0 ? { credit: it } : { debit: -it }), description: `Income tax withheld ${run.period}` });
  }
  const j = await post(tx, ctx, { companyId: run.company_id, type: 'payroll', date: on, memo: `Payroll ${run.period}`, source: { type: 'hr.payroll', id: runId }, lines });

  // Gratuity: the provision equals what everyone on this payroll has accrued (a leaver's to the last day).
  // Leavers are paid from the provision with paySettlement, before they drop off the next payroll.
  const target = await one(tx, `SELECT coalesce(sum(gratuity_balance), 0)::float AS t FROM hr.payslips WHERE run_id = $1`, [runId]);
  const change = roundMoney(target.t - await provisionBalance(tx, run.company_id));
  let gj = null;
  if (change !== 0) {
    gj = await post(tx, ctx, { companyId: run.company_id, type: 'gratuity', date: on, memo: `End-of-service provision ${run.period}`,
      source: { type: 'hr.gratuity', id: runId },
      lines: change > 0
        ? [{ account: 'role:eosb_expense', debit: change }, { account: 'role:eosb_provision', credit: change }]
        : [{ account: 'role:eosb_provision', debit: -change }, { account: 'role:eosb_expense', credit: -change }] });
  }
  await tx.query(`UPDATE hr.payroll_runs SET status = 'posted', journal_id = $2, gratuity_journal_id = $3, gratuity_change = $4 WHERE id = $1`,
    [runId, j.id, gj?.id ?? null, change]);
  await emit(tx, 'payroll.posted', run.company_id, { run_id: runId, period: run.period, gross: Number(run.gross_total), net: Number(run.net_total),
    employees: Number((await one(tx, 'SELECT count(*) AS n FROM hr.payslips WHERE run_id = $1', [runId])).n), journal_no: j.no });
  return getPayroll(tx, ctx, runId);
}

/**
 * Final settlement for a leaver: the end-of-service benefit, under the country's
 * rule and the reason the contract ended, is paid out of the 2500 provision. The
 * provision held the full entitlement; whatever a resignation does not pay is
 * released by the next payroll's true-up.
 */
export async function paySettlement(tx: Tx, ctx: Ctx, contractId: string, input: { date: string; bankAccount?: string }) {
  const k = await one(tx, `SELECT k.*, e.employee_no, e.first_name || ' ' || e.last_name AS name FROM hr.contracts k
                             JOIN org.employees e ON e.id = k.employee_id WHERE k.id = $1`, [contractId]);
  if (!k) throw new NotFoundError('contract');
  await authorize(tx, ctx, 'hr.payroll.run', { unitId: k.company_id });
  if (k.status !== 'ended') throw new ConflictError('end the contract first');
  if (await one(tx, `SELECT 1 FROM fin.journals WHERE source_type = 'hr.settlement' AND source_id = $1 AND status = 'posted'`, [contractId])) {
    throw new ConflictError('the settlement is already paid');
  }
  const amount = await endOfService(tx, k, dstr(k.end_date)!, k.end_reason);
  if (amount === 0) return { amount: 0, journalId: null, note: 'no end-of-service benefit is due for this length of service and reason' };
  const bank = await resolveAccount(tx, k.company_id, input.bankAccount ?? 'role:bank');
  const j = await post(tx, ctx, { companyId: k.company_id, type: 'payroll_payment', date: input.date,
    memo: `End-of-service gratuity ${k.employee_no} ${k.name}`, source: { type: 'hr.settlement', id: contractId },
    lines: [{ account: 'role:eosb_provision', debit: amount }, { account: bank.id, credit: amount }] });
  return { amount, journalId: j.id };
}

/** Pay net salaries from a bank account; in the UAE also produce the WPS salary information file. */
export async function payPayroll(tx: Tx, ctx: Ctx, runId: string, input: { date: string; bankAccount?: string; employerId?: string; employerBankCode?: string; payerAccount?: string }) {
  const run = await one(tx, 'SELECT * FROM hr.payroll_runs WHERE id = $1 FOR UPDATE', [runId]);
  if (!run) throw new NotFoundError('payroll run');
  await authorize(tx, ctx, 'hr.payroll.run', { unitId: run.company_id, attrs: { amount: Number(run.net_total) } });
  if (run.status !== 'posted') throw new ConflictError(run.status === 'paid' ? 'the payroll is already paid' : 'post the payroll first');
  const bank = await resolveAccount(tx, run.company_id, input.bankAccount ?? 'role:bank');
  const pack = await companyPack(tx, run.company_id);
  const wps = pack.wps;
  if (wps && (!input.employerId || !input.employerBankCode)) throw new ValidationError('the MOHRE employer id and the employer bank routing code are needed for the WPS file');
  const sif = wps ? await wpsFile(tx, runId, input.employerId!, input.employerBankCode!, new Date())
    : pack.gccWps ? await gccWpsFile(tx, runId, pack.gccWps, { employerId: input.employerId, employerBankCode: input.employerBankCode, payerAccount: input.payerAccount }, new Date())
    : pack.sepa ? await sepaSalaryFile(tx, runId, bank.id, input.date)
    : { fileName: null, content: null, records: 0, total: Number(run.net_total) };
  const j = await post(tx, ctx, { companyId: run.company_id, type: 'payroll_payment', date: input.date, memo: `Salaries paid ${run.period}${wps ? ' (WPS)' : ''}`,
    source: { type: 'hr.payroll', id: runId },
    lines: [{ account: 'role:salaries_payable', debit: Number(run.net_total) }, { account: bank.id, credit: Number(run.net_total) }] });
  if (pack.sepa || pack.gccWps) await tx.query(`UPDATE hr.payroll_runs SET payment_file = $2 WHERE id = $1`, [runId, sif.content]);
  await tx.query(`UPDATE hr.payroll_runs SET status = 'paid', payment_journal_id = $2 WHERE id = $1`, [runId, j.id]);
  return { journalId: j.id, ...sif, note: pack.payrollFileGap ?? null };
}

/**
 * UAE WPS salary information file: one EDR record per employee and an SCR control record.
 * EDR, person id (14), agent routing code (9), IBAN, pay start, pay end, days, fixed pay, variable pay, days on leave
 * SCR, employer id (13), bank code (9), file date, file time (HHMM), salary month (MMYYYY), records, total, AED, reference
 */
export async function wpsFile(tx: Tx, runId: string, employerId: string, employerBankCode: string, now: Date) {
  if (!/^\d{13}$/.test(employerId)) throw new ValidationError('the MOHRE employer (establishment) id has 13 digits');
  if (!/^\d{9}$/.test(employerBankCode)) throw new ValidationError('the employer bank routing code has 9 digits');
  const run = await one(tx, 'SELECT * FROM hr.payroll_runs WHERE id = $1', [runId]);
  const { from, to } = periodBounds(run.period);
  const slips = await many(tx, `SELECT s.*, k.wps_person_id, k.bank_routing_code, k.iban, e.employee_no FROM hr.payslips s
                                  JOIN hr.contracts k ON k.id = s.contract_id JOIN org.employees e ON e.id = s.employee_id
                                 WHERE s.run_id = $1 AND s.net > 0 ORDER BY e.employee_no`, [runId]);
  const missing = slips.filter((s) => !s.wps_person_id || !s.bank_routing_code || !s.iban).map((s) => s.employee_no);
  if (missing.length) throw new ValidationError(`WPS details (person id, routing code, IBAN) are missing for ${missing.join(', ')}`);
  const m2 = (n: number) => n.toFixed(2);
  let total = 0;
  const edr = slips.map((s) => {
    const net = Number(s.net), variable = Math.min(Number(s.additions), net), fixed = roundMoney(net - variable);
    total += net;
    return ['EDR', s.wps_person_id, s.bank_routing_code, s.iban, from, to, Math.round(Number(s.paid_days)), m2(fixed), m2(variable), Math.round(Number(s.unpaid_leave_days))].join(',');
  });
  const stamp = iso(now);
  const hhmm = now.toISOString().slice(11, 16).replace(':', '');
  const scr = ['SCR', employerId, employerBankCode, stamp, hhmm, run.period.slice(5) + run.period.slice(0, 4), edr.length, m2(roundMoney(total)), 'AED', `PAYROLL-${run.period}`].join(',');
  const fileName = `${employerId}${now.toISOString().replace(/[-:T]/g, '').slice(2, 14)}.SIF`;
  return { fileName, content: [...edr, scr].join('\r\n') + '\r\n', records: edr.length, total: roundMoney(total) };
}

const xmlEsc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** SEPA allows a Latin character set only. */
const latin = (v: string, n: number) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9 /\-?:().,'+]/g, ' ').slice(0, n);

/**
 * SEPA salary payments: an ISO 20022 pain.001.001.03 credit transfer file with
 * category purpose SALA, one transfer per employee to the IBAN on the contract,
 * drawn on the paying bank account's IBAN (Finance: bank details).
 */
export async function sepaSalaryFile(tx: Tx, runId: string, bankAccountId: string, executionDate: string) {
  const run = await one(tx, 'SELECT * FROM hr.payroll_runs WHERE id = $1', [runId]);
  const c = await company(tx, run.company_id);
  const bank = await one(tx, 'SELECT * FROM fin.bank_details WHERE account_id = $1', [bankAccountId]);
  if (!bank?.iban) throw new ValidationError('the paying bank account needs an IBAN in its bank details for the SEPA salary file (Finance: bank)');
  const slips = await many(tx, `SELECT s.net::float AS net, k.iban, e.employee_no, e.first_name || ' ' || e.last_name AS name FROM hr.payslips s
                                  JOIN hr.contracts k ON k.id = s.contract_id JOIN org.employees e ON e.id = s.employee_id
                                 WHERE s.run_id = $1 AND s.net > 0 ORDER BY e.employee_no`, [runId]);
  const missing = slips.filter((s) => !s.iban).map((s) => s.employee_no);
  if (missing.length) throw new ValidationError(`add the IBAN to the contract of ${missing.join(', ')} for the SEPA salary file`);
  const total = roundMoney(slips.reduce((x, s) => x + s.net, 0));
  const id = `SAL-${run.period}-${String(Date.now()).slice(-6)}`;
  const tx2 = slips.map((s, i) => `
      <CdtTrfTxInf>
        <PmtId><EndToEndId>${xmlEsc(`SAL-${run.period}-${i + 1}`)}</EndToEndId></PmtId>
        <Amt><InstdAmt Ccy="${c.base_currency}">${s.net.toFixed(2)}</InstdAmt></Amt>
        <Cdtr><Nm>${xmlEsc(latin(s.name, 70))}</Nm></Cdtr>
        <CdtrAcct><Id><IBAN>${normalizeIban(s.iban)}</IBAN></Id></CdtrAcct>
        <RmtInf><Ustrd>${xmlEsc(latin(`Salary ${run.period}`, 140))}</Ustrd></RmtInf>
      </CdtTrfTxInf>`).join('');
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03">
  <CstmrCdtTrfInitn>
    <GrpHdr><MsgId>${id}</MsgId><CreDtTm>${new Date().toISOString().slice(0, 19)}</CreDtTm><NbOfTxs>${slips.length}</NbOfTxs><CtrlSum>${total.toFixed(2)}</CtrlSum>
      <InitgPty><Nm>${xmlEsc(latin(c.legal_name, 70))}</Nm></InitgPty></GrpHdr>
    <PmtInf>
      <PmtInfId>${id}</PmtInfId><PmtMtd>TRF</PmtMtd><BtchBookg>true</BtchBookg><NbOfTxs>${slips.length}</NbOfTxs><CtrlSum>${total.toFixed(2)}</CtrlSum>
      <PmtTpInf><SvcLvl><Cd>SEPA</Cd></SvcLvl><CtgyPurp><Cd>SALA</Cd></CtgyPurp></PmtTpInf>
      <ReqdExctnDt>${executionDate}</ReqdExctnDt>
      <Dbtr><Nm>${xmlEsc(latin(c.legal_name, 70))}</Nm></Dbtr>
      <DbtrAcct><Id><IBAN>${bank.iban}</IBAN></Id></DbtrAcct>
      <DbtrAgt><FinInstnId>${bank.bic ? `<BIC>${xmlEsc(bank.bic)}</BIC>` : '<Othr><Id>NOTPROVIDED</Id></Othr>'}</FinInstnId></DbtrAgt>
      <ChrgBr>SLEV</ChrgBr>${tx2}
    </PmtInf>
  </CstmrCdtTrfInitn>
</Document>
`;
  return { fileName: `${id}.xml`, content, records: slips.length, total };
}

// --- Social insurance rules ----------------------------------------------------------------

export async function listContributionRules(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'hr.manage', { unitId: companyId });
  const pack = await companyPack(tx, companyId);
  const rules = await many(tx, `SELECT id, code, name, applies_to, employee_pct::float, employer_pct::float, base, monthly_cap::float, active,
                                         after_years::float, employer_pct_after::float, monthly_threshold::float, pre_tax, eligible_up_to::float, annual_cap::float, annual_threshold::float
                                  FROM hr.contribution_rules WHERE company_id = $1 ORDER BY code`, [companyId]);
  return { country: pack.country, endOfService: pack.endOfServiceRule, wps: pack.wps, sepa: pack.sepa ?? false, payrollFileGap: pack.payrollFileGap ?? null,
    incomeTax: pack.incomeTax ?? { method: 'none', rule: 'no income tax on pay' }, rules };
}

export interface ContributionRuleInput {
  code?: string; name?: string; appliesTo?: 'nationals' | 'non_nationals' | 'all'; employeePct?: number; employerPct?: number;
  base?: 'basic' | 'basic_housing' | 'gross'; monthlyCap?: number | null; active?: boolean;
  /** A higher employer rate from this many years of service; null removes the step. */
  afterYears?: number | null; employerPctAfter?: number | null;
  /** Earnings up to this much a month are not charged; null for none. */
  monthlyThreshold?: number | null;
  /** The employee share is taken before income tax. */
  preTax?: boolean;
  /** Only employees whose contract's monthly gross is at most this much are covered; null for everyone. */
  eligibleUpTo?: number | null;
  /** Yearly limits on the earnings charged (a wage base, a yearly exemption); null for none. */
  annualCap?: number | null; annualThreshold?: number | null;
}

/** Add a rule, or change one by its code (rates change by law; payrolls already posted keep the old figures). */
export async function saveContributionRule(tx: Tx, ctx: Ctx, companyId: string, input: ContributionRuleInput & { code: string }) {
  await authorize(tx, ctx, 'hr.manage', { unitId: companyId });
  await company(tx, companyId);
  if (!/^[A-Z0-9_]{2,30}$/.test(input.code)) throw new ValidationError('the code is 2 to 30 capital letters, digits or _');
  const old = await one(tx, 'SELECT * FROM hr.contribution_rules WHERE company_id = $1 AND code = $2', [companyId, input.code]);
  if (!old && !input.name) throw new ValidationError('a new rule needs a name');
  const v = {
    name: input.name ?? old.name, applies_to: input.appliesTo ?? old?.applies_to ?? 'all', employee_pct: input.employeePct ?? old?.employee_pct ?? 0,
    employer_pct: input.employerPct ?? old?.employer_pct ?? 0, base: input.base ?? old?.base ?? 'basic_housing',
    monthly_cap: input.monthlyCap !== undefined ? input.monthlyCap : old?.monthly_cap ?? null, active: input.active ?? old?.active ?? true,
    after_years: input.afterYears !== undefined ? input.afterYears : old?.after_years ?? null,
    employer_pct_after: input.employerPctAfter !== undefined ? input.employerPctAfter : old?.employer_pct_after ?? null,
    monthly_threshold: input.monthlyThreshold !== undefined ? input.monthlyThreshold : old?.monthly_threshold ?? null,
    pre_tax: input.preTax ?? old?.pre_tax ?? false,
    eligible_up_to: input.eligibleUpTo !== undefined ? input.eligibleUpTo : old?.eligible_up_to ?? null,
    annual_cap: input.annualCap !== undefined ? input.annualCap : old?.annual_cap ?? null,
    annual_threshold: input.annualThreshold !== undefined ? input.annualThreshold : old?.annual_threshold ?? null,
  };
  if (v.annual_cap !== null && !(Number(v.annual_cap) > 0)) throw new ValidationError('the yearly cap must be more than 0');
  if (v.annual_threshold !== null && !(Number(v.annual_threshold) >= 0)) throw new ValidationError('the yearly threshold cannot be negative');
  if (v.annual_cap !== null && v.annual_threshold !== null && Number(v.annual_threshold) >= Number(v.annual_cap)) throw new ValidationError('the yearly threshold must be below the yearly cap');
  if (v.eligible_up_to !== null && !(Number(v.eligible_up_to) > 0)) throw new ValidationError('the pay ceiling for cover must be more than 0');
  if (v.monthly_threshold !== null && !(Number(v.monthly_threshold) >= 0)) throw new ValidationError('the monthly threshold cannot be negative');
  if (v.monthly_threshold !== null && v.monthly_cap !== null && Number(v.monthly_threshold) >= Number(v.monthly_cap)) throw new ValidationError('the monthly threshold must be below the cap');
  if ((v.after_years === null) !== (v.employer_pct_after === null)) throw new ValidationError('a stepped rate needs both the years of service and the later employer rate');
  if (v.after_years !== null && !(Number(v.after_years) > 0 && Number(v.after_years) <= 50)) throw new ValidationError('the years of service are more than 0 and at most 50');
  if (v.employer_pct_after !== null && !(Number(v.employer_pct_after) >= 0 && Number(v.employer_pct_after) <= 100)) throw new ValidationError('rates are 0 to 100 percent');
  for (const k of ['employee_pct', 'employer_pct'] as const) if (!(Number(v[k]) >= 0 && Number(v[k]) <= 100)) throw new ValidationError('rates are 0 to 100 percent');
  return one(tx, `INSERT INTO hr.contribution_rules (tenant_id, company_id, code, name, applies_to, employee_pct, employer_pct, base, monthly_cap, active,
                     after_years, employer_pct_after, monthly_threshold, pre_tax, eligible_up_to, annual_cap, annual_threshold)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (tenant_id, company_id, code) DO UPDATE SET name = EXCLUDED.name, applies_to = EXCLUDED.applies_to, employee_pct = EXCLUDED.employee_pct,
        employer_pct = EXCLUDED.employer_pct, base = EXCLUDED.base, monthly_cap = EXCLUDED.monthly_cap, active = EXCLUDED.active,
        after_years = EXCLUDED.after_years, employer_pct_after = EXCLUDED.employer_pct_after, monthly_threshold = EXCLUDED.monthly_threshold, pre_tax = EXCLUDED.pre_tax,
        eligible_up_to = EXCLUDED.eligible_up_to, annual_cap = EXCLUDED.annual_cap, annual_threshold = EXCLUDED.annual_threshold
      RETURNING id, code, name, applies_to, employee_pct::float, employer_pct::float, base, monthly_cap::float, active, after_years::float, employer_pct_after::float,
        monthly_threshold::float, pre_tax, eligible_up_to::float, annual_cap::float, annual_threshold::float`,
    [companyId, input.code, v.name, v.applies_to, v.employee_pct, v.employer_pct, v.base, v.monthly_cap, v.active, v.after_years, v.employer_pct_after,
      v.monthly_threshold, v.pre_tax, v.eligible_up_to, v.annual_cap, v.annual_threshold]);
}
