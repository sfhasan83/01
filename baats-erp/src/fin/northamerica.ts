import { roundMoney } from '../core/money.ts';
import { UAE_CHART, type AccountTemplate } from './coa.ts';
import type { ContributionTemplate, CountryPack, EndReason, TaxCodeTemplate } from './country.ts';
import { US_YEAR } from '../hr/payroll_tax.ts';

/**
 * The United States and Canada.
 *
 * United States: there is no VAT. Sales tax is charged by the states (and their
 * cities and counties) on sales to the customer, and is not recovered on purchases,
 * so a purchase's tax is part of its cost and US purchases carry no taxed code. The
 * pack seeds the base rate of the larger states; a combined local rate is added as a
 * company's own code. The return is a sales tax summary by state. Payroll has Social
 * Security up to its wage base, Medicare with the Additional Medicare Tax above USD
 * 200,000, FUTA on the first USD 7,000, and federal income tax by the IRS percentage
 * method; state income tax is withheld at each employee's rate.
 *
 * Canada: GST at 5% and HST in the harmonised provinces, recovered as input tax
 * credits and declared on the GST34 return. Payroll has CPP (and CPP2 above the
 * year's maximum pensionable earnings) and EI with their yearly maximums.
 */

const chart = (names: Record<string, string>, withheld: string): AccountTemplate[] => {
  const out = UAE_CHART.map((a) => (names[a.code] ? { ...a, name: names[a.code] } : a));
  const at = out.findIndex((a) => a.code === '2230');
  out.splice(at + 1, 0, { code: '2240', name: withheld, type: 'liability', parent: '21', kind: 'L', role: 'income_tax_withheld', manual: false });
  return out;
};
const C = (code: string, name: string, employeePct: number, employerPct: number, extra: Partial<ContributionTemplate> = {}): ContributionTemplate =>
  ({ code, name, appliesTo: 'all', employeePct, employerPct, base: 'gross', monthlyCap: null, ...extra });

/** State base sales tax rates (before local taxes), 2026. */
export const US_STATE_RATES: Record<string, [string, number]> = {
  CA: ['California', 7.25], NY: ['New York', 4], TX: ['Texas', 6.25], FL: ['Florida', 6], WA: ['Washington', 6.5], IL: ['Illinois', 6.25],
  NJ: ['New Jersey', 6.625], PA: ['Pennsylvania', 6], GA: ['Georgia', 4], MA: ['Massachusetts', 6.25], OH: ['Ohio', 5.75], AZ: ['Arizona', 5.6],
};
const US_CODES: TaxCodeTemplate[] = [
  ...Object.entries(US_STATE_RATES).map(([st, [name, rate]]) => ({ code: `ST-${st}`, name: `${name} sales tax ${rate}% (state rate)`, category: 'standard' as const, rate, einvoice: 'S' })),
  { code: 'EXR', name: 'Exempt: sale for resale or to an exempt buyer (certificate held)', category: 'exempt', rate: 0, einvoice: 'E' },
  { code: 'NT', name: 'Not taxable (services not taxed in the state, sales out of state, purchases)', category: 'out_of_scope', rate: 0, einvoice: 'O' },
  { code: 'EXP', name: 'Export', category: 'zero', rate: 0, einvoice: 'G' },
];

/** The state of a US sales tax code, or null. */
export const usState = (code: string) => (/^ST-[A-Z]{2}/.test(code) ? code.slice(3, 5) : null);

export const US_SS_WAGE_BASE = 184500;

export const UNITED_STATES: CountryPack = {
  country: 'US', name: 'United States', currency: 'USD', taxAuthority: 'State revenue departments', region: 'AM',
  vatForm: 'US-SALESTAX', vatFormName: 'Sales tax by state',
  chart: chart({ '2100': 'Sales Tax Collected', '1200': 'Sales Tax Recoverable (not used: US sales tax on purchases is a cost)', '2110': 'Sales Tax Payable to the States',
    '2220': 'FICA and FUTA Payable', '5930': 'Employer Payroll Taxes (FICA, FUTA)', '2400': 'Income Tax Payable', '5950': 'Income Tax Expense',
    '2500': 'Severance Provision', '5920': 'Severance Expense' }, 'Federal and State Income Tax Withheld'),
  taxCodes: US_CODES, salesTaxOnly: true,
  taxNumber: { test: (s) => /^\d{2}-?\d{7}$/.test(s), message: 'an EIN has 9 digits, written as 12-3456789' },
  iban: { re: /^\d{9}-\d{4,17}$/, message: 'the US has no IBAN: enter the ABA routing number (9 digits) and the account number as ROUTING-ACCOUNT, for example 021000021-123456789' },
  defaults: { corporateTaxRate: 21, corporateTaxThreshold: 0 },
  corporateTaxGap: null,
  corporateTaxRule: '21% federal corporate income tax; state corporate taxes are not covered',
  einvoice: null, einvoiceGap: 'the United States has no e-invoicing mandate; invoices are printed or sent as PDF',
  wps: false, sepa: false,
  payrollFileGap: 'the NACHA (ACH) payment file, Form 941, W-2 and state filings are not produced yet; prepare them from the payslips',
  incomeTax: { method: 'us_w4', yearStartMonth: 1,
    codes: { label: 'filing status', default: 'S', values: { S: 'single or married filing separately', M: 'married filing jointly', H: 'head of household' } },
    extraRate: 'State income tax',
    rule: `federal income tax by the IRS Publication 15-T annual percentage method (${US_YEAR} figures) from the employee's Form W-4: filing status, step 2 (multiple jobs), step 3 (dependants), step 4 (other income, deductions, extra withholding); state income tax for the work state (no tax, flat rate, or California and New York brackets), or at the employee's own rate`,
    gap: 'local income taxes (New York City, Pennsylvania EIT, Ohio and Indiana counties) and the states other than the ones listed are taken at the employee\'s rate' },
  contributions: [
    C('SOCIAL_SECURITY', 'Social Security (OASDI) up to the wage base', 6.2, 6.2, { annualCap: US_SS_WAGE_BASE }),
    C('MEDICARE', 'Medicare', 1.45, 1.45),
    C('MEDICARE_ADD', 'Additional Medicare Tax on wages above USD 200,000', 0.9, 0, { annualThreshold: 200000 }),
    C('FUTA', 'Federal unemployment tax (after the state credit) on the first USD 7,000', 0, 0.6, { annualCap: 7000 }),
  ],
  endOfServiceRule: 'no statutory severance: employment is at will; severance under a company plan is paid as an addition',
  endOfService: () => 0,
};

/** Canada: provinces with HST, and the GST-only rest. */
const CA_CODES: TaxCodeTemplate[] = [
  { code: 'GST', name: 'GST 5% (Alberta, BC, Manitoba, Quebec, Saskatchewan, the territories)', category: 'standard', rate: 5, einvoice: 'S' },
  { code: 'HST13', name: 'HST 13% (Ontario)', category: 'standard', rate: 13, einvoice: 'S' },
  { code: 'HST14', name: 'HST 14% (Nova Scotia)', category: 'standard', rate: 14, einvoice: 'S' },
  { code: 'HST15', name: 'HST 15% (New Brunswick, Newfoundland and Labrador, Prince Edward Island)', category: 'standard', rate: 15, einvoice: 'S' },
  { code: 'ZR', name: 'Zero rated (basic groceries, prescription drugs, exports)', category: 'zero', rate: 0, einvoice: 'Z' },
  { code: 'EX', name: 'Exempt (financial services, residential rent, health care)', category: 'exempt', rate: 0, einvoice: 'E' },
  { code: 'OS', name: 'Out of scope', category: 'out_of_scope', rate: 0, einvoice: 'O' },
  { code: 'RC', name: 'Imported taxable supply, GST self-assessed (reverse charge)', category: 'reverse_charge', rate: 5, einvoice: null },
];

/** A business number: 9 digits that pass the Luhn check, optionally with the RT0001 GST/HST account. */
export function validBusinessNumber(raw: string): boolean {
  const s = raw.replace(/\s/g, '').toUpperCase();
  if (!/^\d{9}(RT\d{4})?$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) { let d = Number(s[i]) * (i % 2 ? 2 : 1); if (d > 9) d -= 9; sum += d; }
  return sum % 10 === 0;
}

export const CA_YMPE = 74600, CA_YAMPE = 85000, CA_EI_MAX = 68900;

/**
 * Ontario Employment Standards Act termination pay: a week's pay for each year of
 * service, at most eight, after three months' service, when the employer ends the
 * employment without cause.
 */
export function canadaTerminationPay(pay: { basic: number; housing: number }, joined: string, at: string, reason?: EndReason | null): number {
  if (at <= joined || reason !== 'termination') return 0;
  const years = (Date.parse(`${at}T00:00:00Z`) - Date.parse(`${joined}T00:00:00Z`)) / 86_400_000 / 365.25;
  if (years < 0.25) return 0;
  const weekly = (pay.basic + pay.housing) * 12 / 52;
  return roundMoney(weekly * Math.min(8, Math.max(1, Math.floor(years))));
}

export const CANADA: CountryPack = {
  country: 'CA', name: 'Canada', currency: 'CAD', taxAuthority: 'CRA', region: 'AM',
  vatForm: 'CA-GST34', vatFormName: 'GST/HST return (GST34)',
  chart: chart({ '2100': 'GST/HST Collected', '1200': 'GST/HST Input Tax Credits', '2110': 'GST/HST Payable to the CRA',
    '2220': 'CPP and EI Payable', '5930': 'Employer CPP and EI', '2400': 'Income Tax Payable', '5950': 'Income Tax Expense',
    '2500': 'Termination Pay Provision', '5920': 'Termination Pay Expense' }, 'Income Tax Deductions at Source'),
  taxCodes: CA_CODES,
  taxNumber: { test: validBusinessNumber, message: 'a business number has 9 digits (with RT0001 for the GST/HST account) and must pass the check digit' },
  iban: { re: /^\d{5}-\d{3}-\d{7,12}$/, message: 'Canada has no IBAN: enter the transit (5 digits), institution (3 digits) and account number as TRANSIT-INSTITUTION-ACCOUNT' },
  defaults: { corporateTaxRate: 26.5, corporateTaxThreshold: 0 },
  corporateTaxGap: null,
  corporateTaxRule: '26.5%: the federal general rate (15%) and Ontario\'s 11.5%; the small business deduction and other provinces\' rates are changed on the company',
  einvoice: null, einvoiceGap: 'Canada has no e-invoicing mandate; invoices are printed or sent as PDF',
  wps: false, sepa: false,
  payrollFileGap: 'the T4, ROE and PD7A remittance are not produced yet; prepare them from the payslips',
  incomeTax: { method: 'ca_t4127', yearStartMonth: 1, rule: 'federal and provincial income tax by the CRA T4127 formula (2026): the TD1 claims or basic personal amounts, credits for CPP and EI, the Canada employment amount, enhanced CPP deducted from income, Ontario surtax and health premium',
    gap: 'only Ontario, British Columbia and Alberta are calculated; employees in other provinces (and Quebec, which has its own TP-1015.F) are taxed at their combined rate on the contract' },
  contributions: [
    C('CPP', 'Canada Pension Plan on earnings above the basic exemption, up to the YMPE', 5.95, 5.95, { monthlyThreshold: 291.67, annualCap: CA_YMPE }),
    C('CPP2', 'Second CPP contribution between the YMPE and the YAMPE', 4, 4, { annualThreshold: CA_YMPE, annualCap: CA_YAMPE }),
    C('EI', 'Employment Insurance up to the maximum insurable earnings (employer 1.4 times)', 1.63, 2.282, { annualCap: CA_EI_MAX }),
  ],
  endOfServiceRule: 'Ontario termination pay: a week\'s pay for each year of service, at most 8, after 3 months, when the employer ends the employment',
  endOfService: canadaTerminationPay,
};

export const NORTH_AMERICA_PACKS = { US: UNITED_STATES, CA: CANADA };
