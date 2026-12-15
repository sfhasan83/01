import { roundMoney } from '../core/money.ts';
import { UAE_CHART, type AccountTemplate } from './coa.ts';
import type { ContributionTemplate, CountryPack, EndReason, TaxCodeTemplate } from './country.ts';
import { australiaAnnual, newZealandAnnual } from '../hr/incometax.ts';

/**
 * Australia and New Zealand: GST (10% and 15%), the BAS and the GST101A return,
 * Peppol PINT A-NZ e-invoices, and payroll with PAYG withholding and the
 * superannuation guarantee in Australia, PAYE, the ACC earners' levy and KiwiSaver
 * in New Zealand.
 */

const chart = (names: Record<string, string>, withheld: string): AccountTemplate[] => {
  const out = UAE_CHART.map((a) => (names[a.code] ? { ...a, name: names[a.code] } : a));
  const at = out.findIndex((a) => a.code === '2230');
  out.splice(at + 1, 0, { code: '2240', name: withheld, type: 'liability', parent: '21', kind: 'L', role: 'income_tax_withheld', manual: false });
  return out;
};
const C = (code: string, name: string, employeePct: number, employerPct: number, extra: Partial<ContributionTemplate> = {}): ContributionTemplate =>
  ({ code, name, appliesTo: 'all', employeePct, employerPct, base: 'gross', monthlyCap: null, ...extra });

/** An ABN: 11 digits; subtract 1 from the first, weight them, and the sum divides by 89. */
export function validAbn(raw: string): boolean {
  const s = raw.replace(/\s/g, '');
  if (!/^\d{11}$/.test(s)) return false;
  const w = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
  const sum = [...s].reduce((x, d, i) => x + (Number(d) - (i === 0 ? 1 : 0)) * w[i], 0);
  return sum % 89 === 0;
}

/** An IRD (GST) number: 8 or 9 digits with the IRD check digit (two weightings). */
export function validIrd(raw: string): boolean {
  const s = raw.replace(/[\s-]/g, '');
  if (!/^\d{8,9}$/.test(s)) return false;
  const n = s.padStart(9, '0');
  const body = n.slice(0, 8), check = Number(n[8]);
  for (const w of [[3, 2, 7, 6, 5, 4, 3, 2], [7, 4, 3, 2, 5, 2, 7, 6]]) {
    const r = [...body].reduce((x, d, i) => x + Number(d) * w[i], 0) % 11;
    const c = r === 0 ? 0 : 11 - r;
    if (c !== 10) return c === check;
  }
  return false;
}

/**
 * GST codes. The e-invoice category follows PINT A-NZ: S standard, Z GST-free,
 * E input taxed, G export, O not reportable.
 */
const AU_CODES: TaxCodeTemplate[] = [
  { code: 'GST', name: 'GST 10%', category: 'standard', rate: 10, einvoice: 'S' },
  { code: 'CAP', name: 'GST 10% on capital purchases (BAS G10)', category: 'standard', rate: 10, einvoice: 'S' },
  { code: 'FRE', name: 'GST-free (basic food, health, education)', category: 'zero', rate: 0, einvoice: 'Z' },
  { code: 'EXP', name: 'GST-free export', category: 'zero', rate: 0, einvoice: 'G' },
  { code: 'INP', name: 'Input taxed (financial supplies, residential rent)', category: 'exempt', rate: 0, einvoice: 'E' },
  { code: 'NR', name: 'Not reportable (wages, private, out of scope)', category: 'out_of_scope', rate: 0, einvoice: 'O' },
  { code: 'RC', name: 'Imported services GST 10% (reverse charge)', category: 'reverse_charge', rate: 10, einvoice: null },
];
const NZ_CODES: TaxCodeTemplate[] = [
  { code: 'GST', name: 'GST 15%', category: 'standard', rate: 15, einvoice: 'S' },
  { code: 'ZR', name: 'Zero rated (exports, going concern)', category: 'zero', rate: 0, einvoice: 'Z' },
  { code: 'EXP', name: 'Zero rated export', category: 'zero', rate: 0, einvoice: 'G' },
  { code: 'EX', name: 'Exempt (financial services, residential rent)', category: 'exempt', rate: 0, einvoice: 'E' },
  { code: 'NG', name: 'No GST (out of scope)', category: 'out_of_scope', rate: 0, einvoice: 'O' },
  { code: 'RC', name: 'Imported services GST 15% (reverse charge)', category: 'reverse_charge', rate: 15, einvoice: null },
];

/**
 * Fair Work Act redundancy pay (National Employment Standards, section 119), when the
 * employer ends a job it no longer needs done: from 4 weeks after one year to 16 weeks
 * at nine years, and 12 weeks from ten years. Small businesses (fewer than 15
 * employees) are exempt; change the reason if that applies.
 */
export function australiaRedundancy(pay: { basic: number; housing: number }, joined: string, at: string, reason?: EndReason | null): number {
  if (at <= joined || reason !== 'termination') return 0;
  const years = (Date.parse(`${at}T00:00:00Z`) - Date.parse(`${joined}T00:00:00Z`)) / 86_400_000 / 365.25;
  const weeks = years < 1 ? 0 : [4, 6, 7, 8, 10, 11, 13, 14, 16][Math.floor(years) - 1] ?? 12;
  return roundMoney((pay.basic + pay.housing) * 12 / 52 * weeks);
}

export const AU_SG_RATE = 12, AU_MAX_SUPER_BASE_QUARTER = 62500;

export const AUSTRALIA: CountryPack = {
  country: 'AU', name: 'Australia', currency: 'AUD', taxAuthority: 'ATO', region: 'OC',
  vatForm: 'AU-BAS', vatFormName: 'Business activity statement (BAS)',
  chart: chart({ '2100': 'GST Collected', '1200': 'GST Paid (input tax credits)', '2110': 'GST Payable to the ATO', '2220': 'Superannuation Payable',
    '5930': 'Superannuation Guarantee Expense', '2400': 'Income Tax Payable', '5950': 'Income Tax Expense', '2500': 'Redundancy Provision', '5920': 'Redundancy Expense' },
  'PAYG Withholding Payable'),
  taxCodes: AU_CODES,
  taxNumber: { test: validAbn, message: 'an ABN has 11 digits and must pass the ABN check' },
  iban: { re: /^\d{6}-\d{6,10}$/, message: 'Australia has no IBAN: enter the BSB (6 digits) and account number as BSB-ACCOUNT, for example 062000-12345678' },
  defaults: { corporateTaxRate: 30, corporateTaxThreshold: 0 },
  corporateTaxGap: null,
  corporateTaxRule: '30%, or 25% for a base rate entity (turnover under AUD 50 million) set on the company; franking is not covered',
  einvoice: 'pint_anz', wps: false, sepa: false,
  payrollFileGap: 'Single Touch Payroll reporting and the ABA bank file are not produced yet; prepare them from the payslips',
  incomeTax: { method: 'annualised', annualTax: australiaAnnual, yearStartMonth: 7,
    codes: { label: 'tax-free threshold', default: 'T', values: { T: 'tax-free threshold claimed', N: 'tax-free threshold not claimed (second job)' } },
    rule: 'PAYG withholding at the resident rates from 1 July 2024 with the 2% Medicare levy (shaded in above the low-income threshold), the month\'s pay annualised',
    gap: 'the ATO Schedule 1 weekly coefficients round a few dollars differently; HELP, Medicare levy exemptions, non-residents and working holiday makers are not covered' },
  contributions: [
    C('SUPER_SG', `Superannuation guarantee ${AU_SG_RATE}% of ordinary time earnings`, 0, AU_SG_RATE, { monthlyCap: roundMoney(AU_MAX_SUPER_BASE_QUARTER / 3) }),
  ],
  endOfServiceRule: 'redundancy pay under the National Employment Standards: 4 weeks after one year rising to 16 weeks at nine years, 12 weeks from ten; only when the employer ends the job',
  endOfService: australiaRedundancy,
};

export const NZ_ACC_RATE = 1.67, NZ_ACC_MAX = 152790;

export const NEW_ZEALAND: CountryPack = {
  country: 'NZ', name: 'New Zealand', currency: 'NZD', taxAuthority: 'Inland Revenue', region: 'OC',
  vatForm: 'NZ-GST101A', vatFormName: 'GST return (GST101A)',
  chart: chart({ '2100': 'GST on Sales', '1200': 'GST on Purchases', '2110': 'GST Payable to Inland Revenue', '2220': 'KiwiSaver and ACC Payable',
    '5930': 'Employer KiwiSaver Contributions', '2400': 'Income Tax Payable', '5950': 'Income Tax Expense', '2500': 'Redundancy Provision', '5920': 'Redundancy Expense' },
  'PAYE Payable to Inland Revenue'),
  taxCodes: NZ_CODES,
  taxNumber: { test: validIrd, message: 'a GST (IRD) number has 8 or 9 digits and must pass the IRD check' },
  iban: { re: /^\d{2}-\d{4}-\d{7}-\d{2,3}$/, message: 'New Zealand has no IBAN: enter the account as BANK-BRANCH-ACCOUNT-SUFFIX, for example 12-3140-0123456-00' },
  defaults: { corporateTaxRate: 28, corporateTaxThreshold: 0 },
  corporateTaxGap: null,
  corporateTaxRule: '28% company tax; imputation credits are not covered',
  einvoice: 'pint_anz', wps: false, sepa: false,
  payrollFileGap: 'payday filing (employment information) and bank payment files are not produced yet; prepare them from the payslips',
  incomeTax: { method: 'annualised', annualTax: newZealandAnnual, yearStartMonth: 4,
    codes: { label: 'tax code', default: 'M', values: { M: 'main income', 'M SL': 'main income with a student loan', S: 'secondary income (17.5%)', SH: 'secondary income (30%)', ST: 'secondary income (33%)' } },
    rule: 'PAYE at the rates from 31 July 2024 by the employee\'s tax code, with the student loan deduction for SL codes, the month\'s pay annualised',
    gap: 'the independent earner tax credit (ME codes), tailored tax codes and ESCT on employer KiwiSaver contributions are not calculated' },
  contributions: [
    C('ACC_EARNERS', 'ACC earners\' levy up to the maximum liable earnings', NZ_ACC_RATE, 0, { annualCap: NZ_ACC_MAX }),
    C('KIWISAVER', 'KiwiSaver (from 1 April 2026: 3.5% each)', 3.5, 3.5),
  ],
  endOfServiceRule: 'no statutory redundancy pay: what the employment agreement provides is paid as an addition',
  endOfService: () => 0,
};

export const OCEANIA_PACKS = { AU: AUSTRALIA, NZ: NEW_ZEALAND };
