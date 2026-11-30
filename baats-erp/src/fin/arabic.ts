/**
 * Arabic script for the PDF: letters joined into their contextual forms
 * (isolated, final, initial, medial, as the Unicode presentation forms) with the
 * lam-alef ligatures, and a line laid out right to left with numbers and Latin
 * words kept left to right inside it. Covers Arabic and the letters Persian and
 * Urdu add. Short vowel marks are left out of the printed text.
 */

// [isolated, final, initial, medial]; two forms for letters that join on the right only.
const FORMS: Record<number, number[]> = {
  0x0621: [0xfe80], 0x0622: [0xfe81, 0xfe82], 0x0623: [0xfe83, 0xfe84], 0x0624: [0xfe85, 0xfe86], 0x0625: [0xfe87, 0xfe88],
  0x0626: [0xfe89, 0xfe8a, 0xfe8b, 0xfe8c], 0x0627: [0xfe8d, 0xfe8e], 0x0628: [0xfe8f, 0xfe90, 0xfe91, 0xfe92], 0x0629: [0xfe93, 0xfe94],
  0x062a: [0xfe95, 0xfe96, 0xfe97, 0xfe98], 0x062b: [0xfe99, 0xfe9a, 0xfe9b, 0xfe9c], 0x062c: [0xfe9d, 0xfe9e, 0xfe9f, 0xfea0],
  0x062d: [0xfea1, 0xfea2, 0xfea3, 0xfea4], 0x062e: [0xfea5, 0xfea6, 0xfea7, 0xfea8], 0x062f: [0xfea9, 0xfeaa], 0x0630: [0xfeab, 0xfeac],
  0x0631: [0xfead, 0xfeae], 0x0632: [0xfeaf, 0xfeb0], 0x0633: [0xfeb1, 0xfeb2, 0xfeb3, 0xfeb4], 0x0634: [0xfeb5, 0xfeb6, 0xfeb7, 0xfeb8],
  0x0635: [0xfeb9, 0xfeba, 0xfebb, 0xfebc], 0x0636: [0xfebd, 0xfebe, 0xfebf, 0xfec0], 0x0637: [0xfec1, 0xfec2, 0xfec3, 0xfec4],
  0x0638: [0xfec5, 0xfec6, 0xfec7, 0xfec8], 0x0639: [0xfec9, 0xfeca, 0xfecb, 0xfecc], 0x063a: [0xfecd, 0xfece, 0xfecf, 0xfed0],
  0x0641: [0xfed1, 0xfed2, 0xfed3, 0xfed4], 0x0642: [0xfed5, 0xfed6, 0xfed7, 0xfed8], 0x0643: [0xfed9, 0xfeda, 0xfedb, 0xfedc],
  0x0644: [0xfedd, 0xfede, 0xfedf, 0xfee0], 0x0645: [0xfee1, 0xfee2, 0xfee3, 0xfee4], 0x0646: [0xfee5, 0xfee6, 0xfee7, 0xfee8],
  0x0647: [0xfee9, 0xfeea, 0xfeeb, 0xfeec], 0x0648: [0xfeed, 0xfeee], 0x0649: [0xfeef, 0xfef0], 0x064a: [0xfef1, 0xfef2, 0xfef3, 0xfef4],
  // Persian and Urdu
  0x067e: [0xfb56, 0xfb57, 0xfb58, 0xfb59], 0x0686: [0xfb7a, 0xfb7b, 0xfb7c, 0xfb7d], 0x0698: [0xfb8a, 0xfb8b], 0x06a9: [0xfb8e, 0xfb8f, 0xfb90, 0xfb91],
  0x06af: [0xfb92, 0xfb93, 0xfb94, 0xfb95], 0x06cc: [0xfbfc, 0xfbfd, 0xfbfe, 0xfbff], 0x0679: [0xfb66, 0xfb67, 0xfb68, 0xfb69], 0x0688: [0xfb88, 0xfb89],
  0x0691: [0xfb8c, 0xfb8d], 0x06ba: [0xfb9e, 0xfb9f], 0x06be: [0xfbaa, 0xfbab, 0xfbac, 0xfbad], 0x06c1: [0xfba6, 0xfba7, 0xfba8, 0xfba9], 0x06d2: [0xfbae, 0xfbaf],
};
// Lam followed by these alefs makes one ligature: [isolated, final].
const LAM_ALEF: Record<number, [number, number]> = { 0x0622: [0xfef5, 0xfef6], 0x0623: [0xfef7, 0xfef8], 0x0625: [0xfef9, 0xfefa], 0x0627: [0xfefb, 0xfefc] };
const TATWEEL = 0x0640;

const isMark = (c: number) => (c >= 0x064b && c <= 0x065f) || c === 0x0670 || (c >= 0x06d6 && c <= 0x06ed);
const joinsBoth = (c: number) => c === TATWEEL || (FORMS[c]?.length ?? 0) === 4;
const joinsRight = (c: number) => c === TATWEEL || (FORMS[c]?.length ?? 0) >= 2;
export const isArabic = (c: number) => (c >= 0x0600 && c <= 0x06ff) || (c >= 0x0750 && c <= 0x077f) || (c >= 0xfb50 && c <= 0xfdff) || (c >= 0xfe70 && c <= 0xfeff);
export const hasArabic = (s: string) => /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/.test(s);

/** Join the letters of a logical (typed-order) string into their presentation forms. */
export function shape(s: string): string {
  const cs = [...s].map((ch) => ch.codePointAt(0)!).filter((c) => !isMark(c));
  const out: number[] = [];
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    const forms = FORMS[c];
    if (!forms && c !== TATWEEL) { out.push(c); continue; }
    const prev = i > 0 ? cs[i - 1] : 0;
    const linkBefore = i > 0 && joinsBoth(prev) && joinsRight(c);
    if (c === 0x0644 && LAM_ALEF[cs[i + 1]]) { out.push(LAM_ALEF[cs[i + 1]][linkBefore ? 1 : 0]); i++; continue; }
    if (c === TATWEEL) { out.push(c); continue; }
    const next = cs[i + 1];
    const linkAfter = forms.length === 4 && next !== undefined && joinsRight(next);
    out.push(forms.length === 1 ? forms[0] : linkBefore && linkAfter ? forms[3] : linkBefore ? forms[1] : linkAfter ? forms[2] : forms[0]);
  }
  return String.fromCodePoint(...out);
}

const MIRROR: Record<string, string> = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '«': '»', '»': '«' };
type Dir = 'R' | 'L' | 'N';
const dirOf = (ch: string): Dir => {
  const c = ch.codePointAt(0)!;
  if (isArabic(c) && !(c >= 0x0660 && c <= 0x0669) && !(c >= 0x06f0 && c <= 0x06f9)) return 'R';
  if (/[\p{L}\p{N}]/u.test(ch)) return 'L'; // Latin words and all digits run left to right
  return 'N';
};

/**
 * The visual order of one line, left to right as it is drawn. The line reads
 * right to left when its first letter is Arabic; numbers and Latin words inside
 * it keep their own order.
 */
export function visual(s: string): string {
  const chars = [...shape(s)];
  const dirs = chars.map(dirOf);
  const base: Dir = dirs.find((d) => d !== 'N') ?? 'L';
  // Neutrals take the direction of the strong letters around them, or the line's.
  const resolved = dirs.map((d, i) => {
    if (d !== 'N') return d;
    let a: Dir = base, b: Dir = base;
    for (let j = i - 1; j >= 0; j--) if (dirs[j] !== 'N') { a = dirs[j]; break; }
    for (let j = i + 1; j < dirs.length; j++) if (dirs[j] !== 'N') { b = dirs[j]; break; }
    return a === b ? a : base;
  });
  const runs: { dir: Dir; text: string[] }[] = [];
  chars.forEach((ch, i) => {
    const d = resolved[i];
    if (runs.length && runs[runs.length - 1].dir === d) runs[runs.length - 1].text.push(ch); else runs.push({ dir: d, text: [ch] });
  });
  const shown = runs.map((r) => (r.dir === 'R' ? r.text.reverse().map((ch) => MIRROR[ch] ?? ch).join('') : r.text.join('')));
  return (base === 'R' ? shown.reverse() : shown).join('');
}
