import { ValidationError } from '../core/errors.ts';
import { roundMoney } from '../fin/ledger.ts';

/**
 * Income tax on pay worked out from the official formulas, where earlier
 * phases took a rate per employee:
 *
 *   United States  federal withholding from the Form W-4 (steps 2 to 4) and
 *                  the state withholding of the employee's work state;
 *   Canada         federal and provincial tax by the CRA's T4127 formula, with
 *                  the TD1 claims and the credits for CPP and EI;
 *   Germany        Lohnsteuer by tax class from the §32a tariff, with the
 *                  solidarity surcharge and church tax;
 *   France         the DGFiP's neutral rate grid when no personal rate has
 *                  been received.
 *
 * The figures are the 2026 ones as published for each country; each table is a
 * constant here so a new year is a change of numbers. Where a formula is
 * simplified, the comment beside it says how.
 */

type Bands = { upTo: number[]; rates: number[] };
/** Tax on an amount through progressive bands (upper limits, and one more rate than limits). */
export function banded(x: number, b: Bands): number {
  let tax = 0, lower = 0;
  for (let i = 0; i < b.rates.length; i++) {
    const top = b.upTo[i] ?? Infinity;
    if (x > lower) tax += (Math.min(x, top) - lower) * b.rates[i] / 100;
    lower = top;
  }
  return tax;
}
const scale = (b: Bands, f: number): Bands => ({ upTo: b.upTo.map((u) => u * f), rates: b.rates });
const num = (v: unknown, what: string, min = 0) => {
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new ValidationError(`${what} must be a number of at least ${min}`);
  return n;
};

// ---------------------------------------------------------------------------
// United States
// ---------------------------------------------------------------------------

export const US_YEAR = 2026;
const US_RATES = [10, 12, 22, 24, 32, 35, 37];
export const US_FEDERAL = {
  standardDeduction: { S: 16100, M: 32200, H: 24150 } as Record<string, number>,
  bands: {
    S: { upTo: [12400, 50400, 105700, 201775, 256225, 640600], rates: US_RATES },
    M: { upTo: [24800, 100800, 211400, 403550, 512450, 768700], rates: US_RATES },
    H: { upTo: [17700, 67450, 105700, 201750, 256200, 640600], rates: US_RATES },
  } as Record<string, Bands>,
};

/** Form W-4 (2020 and later): step 2 checkbox, step 3 credits, step 4(a) other income, 4(b) deductions, 4(c) extra a month. */
export interface W4 { multipleJobs?: boolean; dependents?: number; otherIncome?: number; deductions?: number; extra?: number }

/**
 * Federal withholding for a year's wages, by Publication 15-T's annual
 * percentage method (worksheet 1A): wages plus other income, less deductions and
 * the standard deduction, through the year's brackets; with step 2 checked the
 * brackets and the standard deduction are halved (the two jobs share them).
 * The step 3 credits come off the tax. Step 4(c) is added each month by the caller.
 */
export function usFederalYear(annualWages: number, status: string, w4: W4 = {}): number {
  const s = US_FEDERAL.bands[status] ? status : 'S';
  const half = w4.multipleJobs ? 0.5 : 1;
  const taxable = Math.max(0, annualWages + (w4.otherIncome ?? 0) - (w4.deductions ?? 0) - US_FEDERAL.standardDeduction[s] * half);
  return roundMoney(Math.max(0, banded(taxable, scale(US_FEDERAL.bands[s], half)) - (w4.dependents ?? 0)));
}
export const usFederalMonth = (pay: number, status: string, w4: W4 = {}) => roundMoney(usFederalYear(pay * 12, status, w4) / 12 + (w4.extra ?? 0));

/**
 * State withholding. States without a wage tax withhold nothing; flat-rate
 * states take their rate (after the allowance a state gives for each
 * exemption); California and New York go through their brackets after the
 * standard deduction and allowances. Local taxes (New York City, Pennsylvania
 * EIT, Ohio and Indiana counties) are not included: add them as the employee's
 * extra rate.
 */
export const US_NO_WAGE_TAX = ['AK', 'FL', 'NV', 'NH', 'SD', 'TN', 'TX', 'WA', 'WY'];
export const US_FLAT: Record<string, { rate: number; allowance?: number }> = {
  AZ: { rate: 2.5 }, CO: { rate: 4.4 }, GA: { rate: 5.19, allowance: 4000 }, ID: { rate: 5.3 }, IL: { rate: 4.95, allowance: 2925 }, IN: { rate: 3.0, allowance: 1000 },
  IA: { rate: 3.8 }, KY: { rate: 3.5 }, MA: { rate: 5.0, allowance: 4400 }, MI: { rate: 4.25, allowance: 5800 }, MS: { rate: 4.0 }, NC: { rate: 3.99 },
  PA: { rate: 3.07 }, UT: { rate: 4.5 },
};
const CA_SINGLE: Bands = { upTo: [11079, 26264, 41452, 57542, 72724, 371479, 445771, 742953, 1000000], rates: [1.1, 2.2, 4.4, 6.6, 8.8, 10.23, 11.33, 12.43, 13.53, 14.63] };
const NY_SINGLE: Bands = { upTo: [8500, 11700, 13900, 80650, 215400, 1077550, 5000000, 25000000], rates: [4, 4.5, 5.25, 5.5, 6, 6.85, 9.65, 10.3, 10.9] };
const NY_MARRIED: Bands = { upTo: [17150, 23600, 27900, 161550, 323200, 2155350, 5000000, 25000000], rates: NY_SINGLE.rates };
export const US_BRACKET_STATES: Record<string, (wages: number, status: string, allowances: number) => number> = {
  CA: (w, s, n) => Math.max(0, banded(Math.max(0, w - (s === 'S' ? 5706 : 11412)), s === 'M' ? scale(CA_SINGLE, 2) : CA_SINGLE) - n * 158.4),
  NY: (w, s, n) => banded(Math.max(0, w - (s === 'M' ? 16050 : 8000) - n * 1000), s === 'M' ? NY_MARRIED : NY_SINGLE),
};
export const US_STATES = [...US_NO_WAGE_TAX, ...Object.keys(US_FLAT), ...Object.keys(US_BRACKET_STATES)].sort();

export function usStateMonth(state: string, pay: number, status: string, allowances = 0): { name: string; amount: number } {
  if (US_NO_WAGE_TAX.includes(state)) return { name: `${state} has no state income tax on wages`, amount: 0 };
  const yearly = pay * 12;
  const flat = US_FLAT[state];
  if (flat) return { name: `${state} income tax ${flat.rate}%`, amount: roundMoney(Math.max(0, yearly - allowances * (flat.allowance ?? 0)) * flat.rate / 100 / 12) };
  const f = US_BRACKET_STATES[state];
  if (f) return { name: `${state} income tax (${US_YEAR} brackets)`, amount: roundMoney(f(yearly, status, allowances) / 12) };
  throw new ValidationError(`${state} withholding is not calculated yet; give the employee's state rate instead`);
}

// ---------------------------------------------------------------------------
// Canada (T4127)
// ---------------------------------------------------------------------------

export const CA_FEDERAL = { bands: { upTo: [58523, 117045, 181440, 258482], rates: [14, 20.5, 26, 29, 33] } as Bands, bpaMax: 16452, bpaMin: 14829, employmentAmount: 1501 };
interface Province { name: string; bands: Bands; bpa: number; tax?: (basic: number, income: number) => number }
const ontarioHealth = (a: number) => a <= 20000 ? 0 : a <= 25000 ? (a - 20000) * 0.06 : a <= 36000 ? 300 : a <= 38500 ? 300 + (a - 36000) * 0.06 : a <= 48000 ? 450
  : a <= 48600 ? 450 + (a - 48000) * 0.25 : a <= 72000 ? 600 : a <= 72600 ? 600 + (a - 72000) * 0.25 : a <= 200000 ? 750 : a <= 200600 ? 750 + (a - 200000) * 0.25 : 900;
export const CA_PROVINCES: Record<string, Province> = {
  ON: { name: 'Ontario', bands: { upTo: [53891, 107785, 150000, 220000], rates: [5.05, 9.15, 11.16, 12.16, 13.16] }, bpa: 12989,
    // Ontario surtax on the basic provincial tax, then the Ontario Health Premium.
    tax: (t, a) => t + 0.2 * Math.max(0, t - 5818) + 0.36 * Math.max(0, t - 7446) + ontarioHealth(a) },
  BC: { name: 'British Columbia', bands: { upTo: [50363, 100728, 115648, 140430, 190405, 265545], rates: [5.06, 7.7, 10.5, 12.29, 14.7, 16.8, 20.5] }, bpa: 13216 },
  AB: { name: 'Alberta', bands: { upTo: [61200, 154259, 185111, 246813, 370220], rates: [8, 10, 12, 13, 14, 15] }, bpa: 22769 },
};

/**
 * One month's federal and provincial tax. A is the year's taxable income (pay
 * less the enhanced CPP contributions, which are deducted from income); the
 * credits at the lowest rate are the TD1 claim (or the basic personal amount),
 * the base CPP and EI contributions for the year, and (federal) the Canada
 * employment amount. Ontario adds its surtax and health premium.
 */
export function canadaMonth(pay: number, province: string, opts: { federalClaim?: number; provincialClaim?: number; cpp: number; cpp2: number; ei: number }) {
  const p = CA_PROVINCES[province];
  if (!p) throw new ValidationError(`${province} tax is not calculated yet; give the employee's combined rate instead`);
  const enhanced = opts.cpp / 5.95 + opts.cpp2;
  const a = Math.max(0, (pay - enhanced) * 12);
  const cppBase = (opts.cpp - opts.cpp / 5.95) * 12, ei = opts.ei * 12;
  const f = CA_FEDERAL, low = f.bands.rates[0] / 100;
  const bpa = a <= f.bands.upTo[2] ? f.bpaMax : a >= f.bands.upTo[3] ? f.bpaMin : f.bpaMax - (f.bpaMax - f.bpaMin) * (a - f.bands.upTo[2]) / (f.bands.upTo[3] - f.bands.upTo[2]);
  const federal = Math.max(0, banded(a, f.bands) - low * ((opts.federalClaim ?? bpa) + cppBase + ei + Math.min(a, f.employmentAmount)));
  const pl = p.bands.rates[0] / 100;
  const basic = Math.max(0, banded(a, p.bands) - pl * ((opts.provincialClaim ?? p.bpa) + cppBase + ei));
  const provincial = p.tax ? p.tax(basic, a) : basic;
  return { federal: roundMoney(federal / 12), provincial: roundMoney(provincial / 12), name: p.name };
}

// ---------------------------------------------------------------------------
// Germany (Lohnsteuer)
// ---------------------------------------------------------------------------

/** The income tax tariff of §32a EStG for 2026. */
export function germanIncomeTax(zve: number): number {
  const x = Math.floor(Math.max(0, zve));
  if (x <= 12348) return 0;
  if (x <= 17799) { const y = (x - 12348) / 10000; return Math.floor((914.51 * y + 1400) * y); }
  if (x <= 69878) { const z = (x - 17799) / 10000; return Math.floor((173.1 * z + 2397) * z + 1034.87); }
  if (x <= 277825) return Math.floor(0.42 * x - 11135.63);
  return Math.floor(0.45 * x - 19470.38);
}
export const DE_SOLI_FREE = 20350;
export const DE_CHURCH_8 = ['BY', 'BW'];

/**
 * A month's Lohnsteuer, solidarity surcharge and church tax by tax class. The
 * year's wage less the employee lump sums (Werbungskosten EUR 1,230 and
 * Sonderausgaben EUR 36, not in class VI), the Vorsorgepauschale (taken here as
 * the employee's own social insurance for the year) and the single parent
 * relief in class II goes through the tariff; class III splits it; classes V
 * and VI use the §39b rule (twice the tax on 125% less the tax on 75%, at least
 * 14%). Child allowances, which lower only the surcharge and church tax, are not
 * applied.
 */
export function germanyMonth(pay: number, opts: { taxClass: number; church?: boolean; state?: string; social: number }) {
  const k = opts.taxClass;
  if (![1, 2, 3, 4, 5, 6].includes(k)) throw new ValidationError('the German tax class is 1 to 6');
  const year = pay * 12;
  const zve = Math.max(0, year - (k === 6 ? 0 : 1230 + 36) - opts.social * 12 - (k === 2 ? 4260 : 0));
  let lst: number;
  if (k === 3) lst = 2 * germanIncomeTax(zve / 2);
  else if (k === 5 || k === 6) lst = Math.max(Math.floor(0.14 * zve), 2 * (germanIncomeTax(zve * 1.25) - germanIncomeTax(zve * 0.75)));
  else lst = germanIncomeTax(zve);
  const free = DE_SOLI_FREE * (k === 3 ? 2 : 1);
  const soli = lst <= free ? 0 : Math.min(lst * 0.055, (lst - free) * 0.119);
  const church = opts.church ? lst * (DE_CHURCH_8.includes(opts.state ?? '') ? 0.08 : 0.09) : 0;
  const m = (v: number) => Math.floor(v / 12 * 100) / 100;
  return { lohnsteuer: m(lst), soli: m(soli), church: m(church) };
}

// ---------------------------------------------------------------------------
// France (prélèvement à la source, neutral rate)
// ---------------------------------------------------------------------------

/** The DGFiP's neutral rate grid for mainland France (monthly taxable pay up to, rate). */
export const FR_NEUTRAL: [number, number][] = [[1620, 0], [1683, 0.5], [1791, 1.3], [1911, 2.1], [2042, 2.9], [2151, 3.5], [2294, 4.1], [2714, 5.3], [3107, 7.5],
  [3539, 9.9], [3983, 11.9], [4648, 13.8], [5574, 15.8], [6974, 17.9], [8711, 20], [12091, 24], [16376, 28], [25706, 33], [55062, 38], [Infinity, 43]];
export const franceNeutralRate = (monthly: number) => FR_NEUTRAL.find(([upTo]) => monthly <= upTo)![1];

// ---------------------------------------------------------------------------
// The contract's tax profile
// ---------------------------------------------------------------------------

/** Check and tidy a contract's tax profile for the payroll's method. */
export function checkProfile(method: string, p: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const known = (keys: string[]) => { for (const k of Object.keys(p)) if (!keys.includes(k)) throw new ValidationError(`${k} is not a tax detail for this country`); };
  if (method === 'us_w4') {
    known(['multipleJobs', 'dependents', 'otherIncome', 'deductions', 'extra', 'state', 'stateAllowances']);
    if (p.multipleJobs !== undefined) out.multipleJobs = p.multipleJobs === true;
    for (const k of ['dependents', 'otherIncome', 'deductions', 'extra', 'stateAllowances']) { const v = num(p[k], k); if (v !== undefined) out[k] = v; }
    if (p.state !== undefined && p.state !== null) {
      const s = String(p.state).toUpperCase();
      if (!/^[A-Z]{2}$/.test(s)) throw new ValidationError('the state is its two-letter code, like CA or NY');
      out.state = s;
    }
  } else if (method === 'ca_t4127') {
    known(['province', 'federalClaim', 'provincialClaim']);
    if (p.province !== undefined) {
      const s = String(p.province).toUpperCase();
      if (!/^(AB|BC|MB|NB|NL|NS|NT|NU|ON|PE|QC|SK|YT)$/.test(s)) throw new ValidationError('the province is its two-letter code, like ON or BC');
      out.province = s;
    }
    for (const k of ['federalClaim', 'provincialClaim']) { const v = num(p[k], k); if (v !== undefined) out[k] = v; }
  } else if (method === 'de_lohnsteuer') {
    known(['taxClass', 'church', 'state']);
    const c = num(p.taxClass, 'taxClass', 1);
    if (c !== undefined) { if (![1, 2, 3, 4, 5, 6].includes(c)) throw new ValidationError('the German tax class is 1 to 6'); out.taxClass = c; }
    if (p.church !== undefined) out.church = p.church === true;
    if (p.state !== undefined) out.state = String(p.state).toUpperCase();
  } else if (Object.keys(p).length) throw new ValidationError('this country takes no other tax details');
  return out;
}
