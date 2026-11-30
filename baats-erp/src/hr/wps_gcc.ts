import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Tx } from '../core/db.ts';
import { authorize } from '../iam/authz.ts';
import { roundMoney } from '../fin/ledger.ts';
import { companyPack } from '../fin/country.ts';

/**
 * Wage protection salary files for Oman, Qatar, Bahrain and Kuwait.
 *
 *   Oman    the Central Bank of Oman WPS file: an employer record (CR number,
 *           paying bank and account, salary year and month, total, records) and
 *           one record per employee (ID type and number, name, bank BIC, account,
 *           working days, net, basic, extra income, deductions, social security)
 *   Qatar   the Qatar Central Bank salary information file (SIF): an employer
 *           record (establishment ID, file date and time, bank short name, IBAN,
 *           salary month, total, records, SIF version) and one record per
 *           employee (QID, visa ID, name, bank short name, account, working days,
 *           net, basic, extra hours, extra income, deductions, payment type)
 *   Bahrain and Kuwait: banks each have their own upload layout, so a salary
 *           transfer file with the fields they ask for (CPR or civil ID, name,
 *           bank, IBAN, net, basic, allowances, deductions)
 *
 * Amounts are in three decimals (the rial and dinars) except Qatar (two).
 */

export type GccWps = 'OM' | 'QA' | 'BH' | 'KW';
const ID_TYPES: Record<GccWps, string[]> = { OM: ['civil_id', 'passport'], QA: ['qid'], BH: ['cpr', 'passport'], KW: ['civil_id', 'passport'] };
const ID_RULES: Record<string, [RegExp, string]> = {
  qid: [/^\d{11}$/, 'a Qatar ID (QID) has 11 digits'], cpr: [/^\d{9}$/, 'a Bahrain CPR number has 9 digits'],
  civil_id: [/^\d{8,12}$/, 'a civil ID has 8 to 12 digits'], passport: [/^[A-Z0-9]{5,12}$/i, 'a passport number has 5 to 12 letters and digits'],
};

/** The employee's identity document and bank, as the wage protection file needs them. */
export async function setWpsDetails(tx: Tx, ctx: Ctx, contractId: string, d: { idType?: string; idNumber?: string; visaId?: string | null; bankCode?: string; iban?: string }) {
  const k = await one(tx, 'SELECT k.*, e.unit_id FROM hr.contracts k JOIN org.employees e ON e.id = k.employee_id WHERE k.id = $1', [contractId]);
  if (!k) throw new NotFoundError('contract');
  await authorize(tx, ctx, 'hr.manage', { unitId: k.unit_id });
  const pack = await companyPack(tx, k.company_id);
  if (!pack.gccWps) throw new ValidationError(pack.wps ? 'UAE contracts take the MOHRE person id and routing code on the contract' : `${pack.name} has no wage protection file`);
  const idType = d.idType ?? k.id_type, idNumber = d.idNumber ?? k.id_number;
  if (idType && !ID_TYPES[pack.gccWps].includes(idType)) throw new ValidationError(`in ${pack.name} the identity document is ${ID_TYPES[pack.gccWps].join(' or ')}`);
  if (idType && idNumber && !ID_RULES[idType][0].test(idNumber)) throw new ValidationError(ID_RULES[idType][1]);
  if (d.iban && !pack.iban.re.test(d.iban.replace(/\s/g, ''))) throw new ValidationError(pack.iban.message);
  if (d.bankCode && !/^[A-Z0-9]{3,11}$/i.test(d.bankCode)) throw new ValidationError('the bank code is the bank\'s short name or BIC: 3 to 11 letters and digits');
  return one(tx, `UPDATE hr.contracts SET id_type = $2, id_number = $3, visa_id = $4, bank_routing_code = coalesce($5, bank_routing_code), iban = coalesce($6, iban)
    WHERE id = $1 RETURNING id, id_type, id_number, visa_id, bank_routing_code, iban`,
    [contractId, idType ?? null, idNumber ?? null, d.visaId === undefined ? k.visa_id : d.visaId, d.bankCode?.toUpperCase() ?? null, d.iban?.replace(/\s/g, '') ?? null]);
}

const csv = (v: unknown) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const row = (xs: unknown[]) => xs.map(csv).join(',');

export interface Employer { employerId?: string; employerBankCode?: string; payerAccount?: string }

const GCC_UTC_OFFSET: Record<GccWps, number> = { OM: 4, QA: 3, BH: 3, KW: 3 };

export async function gccWpsFile(tx: Tx, runId: string, country: GccWps, er: Employer, now: Date) {
  const run = await one(tx, 'SELECT * FROM hr.payroll_runs WHERE id = $1', [runId]);
  if (!run) throw new NotFoundError('payroll run');
  const pack = await companyPack(tx, run.company_id);
  const dp = country === 'QA' ? 2 : 3;
  const m = (n: number) => Number(n).toFixed(dp);
  if (country === 'OM' || country === 'QA') {
    if (!er.employerId) throw new ValidationError(country === 'OM' ? 'the employer commercial registration (CR) number is needed for the WPS file' : 'the employer establishment ID is needed for the SIF');
    if (!er.employerBankCode) throw new ValidationError('the paying bank\'s short name (or BIC) is needed for the WPS file');
    if (!er.payerAccount) throw new ValidationError('the paying account (IBAN or account number) is needed for the WPS file');
  }
  if (country === 'QA' && !/^\d{1,10}$/.test(er.employerId!)) throw new ValidationError('the Qatar establishment ID is up to 10 digits');
  if (er.payerAccount && country === 'QA' && !pack.iban.re.test(er.payerAccount.replace(/\s/g, ''))) throw new ValidationError(pack.iban.message);
  const slips = await many(tx, `SELECT s.*, k.id_type, k.id_number, k.visa_id, k.bank_routing_code, k.iban, e.employee_no,
                                       trim(e.first_name || ' ' || coalesce(e.last_name, '')) AS name
                                  FROM hr.payslips s JOIN hr.contracts k ON k.id = s.contract_id JOIN org.employees e ON e.id = s.employee_id
                                 WHERE s.run_id = $1 AND s.net > 0 ORDER BY e.employee_no`, [runId]);
  const missing = slips.filter((s) => !s.id_number || !s.bank_routing_code || !s.iban || (country === 'QA' && s.id_type !== 'qid')).map((s) => s.employee_no);
  if (missing.length) throw new ValidationError(`wage protection details (identity document, bank and account) are missing for ${missing.join(', ')}`);
  const [year, month] = String(run.period).split('-');
  const total = roundMoney(slips.reduce((x, s) => x + Number(s.net), 0));
  // Banks and the ministries read these stamps as local time (none of these countries uses daylight saving).
  const local = new Date(now.getTime() + GCC_UTC_OFFSET[country] * 3600_000).toISOString();
  const ymd = local.slice(0, 10).replace(/-/g, ''), hhmm = local.slice(11, 16).replace(':', '');
  const extra = (s: any) => Number(s.additions), allow = (s: any) => Number(s.allowances);
  const deductions = (s: any) => roundMoney(Number(s.deductions) + Number(s.income_tax ?? 0));
  let lines: string[], fileName: string;
  if (country === 'OM') {
    lines = [
      row(['Employer CR-NO', 'Payer CR-NO', 'Payer Bank Short Name', 'Payer Account Number', 'Salary Year', 'Salary Month', 'Total Salaries', 'Number Of Records', 'Payment Type']),
      row([er.employerId, er.employerId, er.employerBankCode, er.payerAccount!.replace(/\s/g, ''), year, month, m(total), slips.length, 'Salary']),
      row(['Employee ID Type', 'Employee ID', 'Reference Number', 'Employee Name', 'Employee BIC Code', 'Employee Account', 'Salary Frequency', 'Number Of Working days',
        'Net Salary', 'Basic Salary', 'Extra Hours', 'Extra Income', 'Deductions', 'Social Security Deductions', 'Notes / Comments']),
      ...slips.map((s) => row([s.id_type === 'passport' ? 'P' : 'C', s.id_number, s.employee_no, s.name, s.bank_routing_code, s.iban, 'M', Math.round(Number(s.paid_days)),
        m(s.net), m(s.basic), m(0), m(roundMoney(allow(s) + extra(s))), m(deductions(s)), m(s.employee_contributions), ''])),
    ];
    fileName = `WPS_${er.employerId}_${year}${month}_${ymd}${hhmm}.csv`;
  } else if (country === 'QA') {
    lines = [
      row(['Employer EID', 'File Creation Date', 'File Creation Time', 'Payer EID', 'Payer QID', 'Payer Bank Short Name', 'Payer IBAN', 'Salary Year and Month',
        'Total Salaries', 'Total records', 'SIF Version']),
      row([er.employerId, ymd, hhmm, er.employerId, '', er.employerBankCode, er.payerAccount!.replace(/\s/g, ''), `${year}${month}`, m(total), slips.length, '1']),
      row(['Record Sequence', 'Employee QID', 'Employee Visa ID', 'Employee Name', 'Employee Bank Short Name', 'Employee Account', 'Salary Frequency',
        'Number of Working days', 'Net Salary', 'Basic Salary', 'Extra hours', 'Extra income', 'Deductions', 'Payment Type', 'Notes / Comments']),
      ...slips.map((s, i) => row([i + 1, s.id_number, s.visa_id ?? '', s.name, s.bank_routing_code, s.iban, 'M', Math.round(Number(s.paid_days)),
        m(s.net), m(s.basic), '0', m(roundMoney(allow(s) + extra(s))), m(roundMoney(deductions(s) + Number(s.employee_contributions))), 'Normal Payment', ''])),
    ];
    fileName = `SIF_${er.employerId}_${er.employerBankCode}_${ymd}_${hhmm}.csv`;
  } else {
    const idLabel = country === 'BH' ? 'CPR / Passport' : 'Civil ID / Passport';
    lines = [
      row(['Employer ID', 'Paying Account', 'Salary Month', 'Currency', 'Total', 'Records']),
      row([er.employerId ?? '', er.payerAccount?.replace(/\s/g, '') ?? '', `${year}-${month}`, pack.currency, m(total), slips.length]),
      row(['Seq', idLabel, 'Employee Number', 'Employee Name', 'Bank Code', 'IBAN', 'Net Salary', 'Basic Salary', 'Allowances', 'Variable Pay', 'Deductions',
        'Social Insurance', 'Working Days', 'Payment Purpose']),
      ...slips.map((s, i) => row([i + 1, s.id_number, s.employee_no, s.name, s.bank_routing_code, s.iban, m(s.net), m(s.basic), m(allow(s)), m(extra(s)),
        m(deductions(s)), m(s.employee_contributions), Math.round(Number(s.paid_days)), 'SALARY'])),
    ];
    fileName = `SALARY_${country}_${year}${month}_${ymd}${hhmm}.csv`;
  }
  return { fileName, content: lines.join('\r\n') + '\r\n', records: slips.length, total };
}

/** The wage protection file again, for a payroll already paid (as it was produced then). */
export async function paymentFile(tx: Tx, ctx: Ctx, runId: string) {
  const run = await one(tx, 'SELECT * FROM hr.payroll_runs WHERE id = $1', [runId]);
  if (!run) throw new NotFoundError('payroll run');
  await authorize(tx, ctx, 'hr.payroll.run', { unitId: run.company_id });
  if (!run.payment_file) throw new ConflictError(run.status === 'paid' ? 'no salary file was produced for this payroll' : 'the payroll is not paid yet');
  return { period: run.period, content: run.payment_file as string };
}
