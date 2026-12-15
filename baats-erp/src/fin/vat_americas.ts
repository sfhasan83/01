import { one, type Tx } from '../core/db.ts';
import { fixed } from '../core/money.ts';
import { roundMoney } from './ledger.ts';
import { totalsByCode, type CodeTotals, type Return } from './vat_europe.ts';
import { usState, US_STATE_RATES } from './northamerica.ts';
import type { VatBox } from './tax.ts';

/**
 * Tax returns for the United States, Canada, Australia and New Zealand, built from
 * the ledger's tax-coded lines like the other returns.
 */

const box = (): VatBox => ({ amount: 0, vat: 0 });
const finish = (b: Record<string, VatBox>, labels: Record<string, string>, output: number, input: number, notes: string[]): Return => {
  for (const v of Object.values(b)) { v.amount = roundMoney(v.amount); v.vat = roundMoney(v.vat); }
  return { boxes: b, labels, outputTax: roundMoney(output), inputTax: roundMoney(input), netPayable: roundMoney(output - input), notes };
};
const sales = (t: CodeTotals, test: (code: string) => boolean) =>
  [...t.sales.entries()].filter(([c]) => test(c)).reduce((x, [, s]) => ({ amount: x.amount + s.net, vat: x.vat + s.vat }), box());
const purchases = (t: CodeTotals, test: (code: string) => boolean) =>
  [...t.purchases.entries()].filter(([c]) => test(c)).reduce((x, [, p]) => ({ amount: x.amount + p.net, vat: x.vat + p.vatIn }), box());
const selfAssessed = (t: CodeTotals) => [...t.purchases.values()].reduce((x, p) => x + p.vatOut, 0);

/** United States: taxable sales and sales tax by state, with exempt and non-taxable sales. */
export async function usSalesTaxReturn(tx: Tx, companyId: string, from: string, to: string): Promise<Return> {
  const t = await totalsByCode(tx, companyId, from, to);
  const b: Record<string, VatBox> = {}, labels: Record<string, string> = {};
  for (const [code, s] of t.sales) {
    const st = usState(code);
    if (!st) continue;
    const k = `${st}`;
    labels[k] = `${US_STATE_RATES[st]?.[0] ?? st}: taxable sales and sales tax${code.length > 5 ? ' (with local rates)' : ''}`;
    b[k] ??= box(); b[k].amount += s.net; b[k].vat += s.vat;
  }
  b.EXR = sales(t, (c) => c === 'EXR'); labels.EXR = 'Exempt sales (resale and exemption certificates)';
  b.NT = sales(t, (c) => c === 'NT' || c === 'EXP'); labels.NT = 'Non-taxable and out-of-state sales, exports';
  const tax = Object.entries(b).reduce((x, [k, v]) => x + (k.length === 2 ? v.vat : 0), 0);
  return finish(b, labels, tax, 0, [
    'File each state\'s return on its own portal with the figures for that state; local (city and county) taxes are included where a combined rate code was used.',
    'Use tax on taxable purchases from sellers who did not charge sales tax is not computed. Sales tax on purchases is part of their cost and is not reclaimed.',
  ]);
}

export const CA_LABELS: Record<string, string> = {
  '101': 'Sales and other revenue', '103': 'GST/HST collected or collectible', '104': 'Adjustments (self-assessed on imported supplies)',
  '105': 'Total GST/HST and adjustments', '106': 'Input tax credits (ITCs)', '107': 'Adjustments to ITCs', '108': 'Total ITCs and adjustments',
  '109': 'Net tax (105 minus 108)',
};
/** Canada: the GST34 return. */
export async function canadaGst34(tx: Tx, companyId: string, from: string, to: string): Promise<Return> {
  const t = await totalsByCode(tx, companyId, from, to);
  const b: Record<string, VatBox> = Object.fromEntries(Object.keys(CA_LABELS).map((k) => [k, box()]));
  const s = sales(t, () => true);
  b['101'].amount = s.amount; b['103'].vat = s.vat; b['104'].vat = selfAssessed(t);
  b['105'].vat = b['103'].vat + b['104'].vat;
  b['106'].vat = purchases(t, () => true).vat; b['108'].vat = b['106'].vat;
  b['109'].vat = b['105'].vat - b['108'].vat;
  return finish(b, CA_LABELS, b['105'].vat, b['108'].vat, ['Line 101 is in whole dollars on the form. Quebec\'s QST and the provincial sales taxes of BC, Manitoba and Saskatchewan are filed separately and are not computed.']);
}

export const AU_LABELS: Record<string, string> = {
  G1: 'Total sales (including GST)', G2: 'Export sales', G3: 'Other GST-free sales', G10: 'Capital purchases (including GST)',
  G11: 'Non-capital purchases (including GST)', '1A': 'GST on sales', '1B': 'GST on purchases', W1: 'Total salary, wages and other payments',
  W2: 'Amounts withheld from W1 (PAYG)', '8A': 'Total owed to the ATO (1A plus W2)', '8B': 'Total owed by the ATO (1B)', '9': 'Payment or refund (8A minus 8B)',
};
/** Australia: the business activity statement, GST on the accrual basis and PAYG withholding from the period's payrolls. */
export async function australiaBas(tx: Tx, companyId: string, from: string, to: string): Promise<Return> {
  const t = await totalsByCode(tx, companyId, from, to);
  const b: Record<string, VatBox> = Object.fromEntries(Object.keys(AU_LABELS).map((k) => [k, box()]));
  const all = sales(t, (c) => c !== 'NR');
  b.G1.amount = all.amount + all.vat;
  b.G2.amount = sales(t, (c) => c === 'EXP').amount;
  b.G3.amount = sales(t, (c) => c === 'FRE').amount;
  const cap = purchases(t, (c) => c === 'CAP'), other = purchases(t, (c) => c !== 'CAP' && c !== 'NR');
  b.G10.amount = cap.amount + cap.vat; b.G11.amount = other.amount + other.vat;
  b['1A'].vat = all.vat + selfAssessed(t); b['1B'].vat = cap.vat + other.vat;
  const pay = await one(tx, `SELECT coalesce(sum(gross_total), 0)::float AS w1, coalesce(sum(income_tax_total), 0)::float AS w2 FROM hr.payroll_runs
                              WHERE company_id = $1 AND status IN ('posted', 'paid') AND period BETWEEN $2 AND $3`, [companyId, from.slice(0, 7), to.slice(0, 7)]);
  b.W1.amount = pay.w1; b.W2.vat = pay.w2;
  b['8A'].vat = b['1A'].vat + b.W2.vat; b['8B'].vat = b['1B'].vat; b['9'].vat = b['8A'].vat - b['8B'].vat;
  return finish(b, AU_LABELS, b['1A'].vat, b['1B'].vat, [
    `The BAS is paid as one amount (${fixed(roundMoney(b['9'].vat))}): filing here settles the GST (1A less 1B); the PAYG withheld (W2) is paid from 2240 PAYG Withholding Payable.`,
    'GST is on the accrual basis. PAYG instalments (T1 to T4), fuel tax credits and wine equalisation tax are not computed.',
  ]);
}

export const NZ_LABELS: Record<string, string> = {
  '5': 'Total sales and income (including GST and zero-rated supplies)', '6': 'Zero-rated supplies', '7': 'Box 5 minus box 6',
  '8': 'GST on sales (box 7 x 3/23)', '9': 'Adjustments (GST on imported services)', '10': 'Total GST collected', '11': 'Total purchases and expenses (including GST)',
  '12': 'GST on purchases (box 11 x 3/23)', '13': 'Credit adjustments', '14': 'Total GST credit', '15': 'GST to pay or refund (box 10 minus box 14)',
};
/** New Zealand: the GST101A return, on the invoice basis. */
export async function newZealandGst101(tx: Tx, companyId: string, from: string, to: string): Promise<Return> {
  const t = await totalsByCode(tx, companyId, from, to);
  const b: Record<string, VatBox> = Object.fromEntries(Object.keys(NZ_LABELS).map((k) => [k, box()]));
  const all = sales(t, (c) => c !== 'EX' && c !== 'NG');
  b['5'].amount = all.amount + all.vat;
  b['6'].amount = sales(t, (c) => c === 'ZR' || c === 'EXP').amount;
  b['7'].amount = b['5'].amount - b['6'].amount;
  b['8'].vat = all.vat; b['9'].vat = selfAssessed(t); b['10'].vat = b['8'].vat + b['9'].vat;
  const p = purchases(t, (c) => c !== 'EX' && c !== 'NG');
  b['11'].amount = p.amount + p.vat; b['12'].vat = p.vat; b['14'].vat = b['12'].vat;
  b['15'].vat = b['10'].vat - b['14'].vat;
  return finish(b, NZ_LABELS, b['10'].vat, b['14'].vat, ['Boxes 8 and 12 are the GST in the books; the form\'s 3/23 of boxes 7 and 11 can differ by cents from invoice rounding.']);
}

export const AMERICAS_OCEANIA_RETURNS = { US: usSalesTaxReturn, CA: canadaGst34, AU: australiaBas, NZ: newZealandGst101 };
