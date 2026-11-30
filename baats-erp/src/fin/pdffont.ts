import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

/**
 * A TrueType font embedded in a PDF as a CID font (Type0, Identity-H): text is
 * written as glyph numbers, so any script the font covers can be printed. Only
 * what the PDF needs is read from the font: the character map (format 4), the
 * advance widths and the metrics for the font descriptor.
 */
export class TtfFont {
  readonly bytes: Buffer;
  readonly unitsPerEm: number;
  readonly bbox: number[];
  readonly ascent: number; readonly descent: number; readonly capHeight: number;
  private readonly cmap = new Map<number, number>();
  private readonly widths: number[] = [];
  /** Glyphs used in this document, with the text each stands for (for copy and search). */
  readonly used = new Map<number, string>();

  readonly name: string;

  constructor(name: string, file: string | Buffer) {
    this.name = name;
    const b = this.bytes = Buffer.isBuffer(file) ? file : readFileSync(file);
    const tables = new Map<string, number>();
    for (let i = 0, n = b.readUInt16BE(4); i < n; i++) tables.set(b.toString('latin1', 12 + i * 16, 16 + i * 16), b.readUInt32BE(12 + i * 16 + 8));
    const t = (k: string) => { const o = tables.get(k); if (o === undefined) throw new Error(`the font has no ${k} table`); return o; };
    const head = t('head'), hhea = t('hhea'), hmtx = t('hmtx'), cmap = t('cmap');
    this.unitsPerEm = b.readUInt16BE(head + 18);
    this.bbox = [b.readInt16BE(head + 36), b.readInt16BE(head + 38), b.readInt16BE(head + 40), b.readInt16BE(head + 42)];
    this.ascent = b.readInt16BE(hhea + 4); this.descent = b.readInt16BE(hhea + 6);
    const os2 = tables.get('OS/2');
    this.capHeight = os2 !== undefined && b.readUInt16BE(os2) >= 2 ? b.readInt16BE(os2 + 88) : this.ascent;
    const nh = b.readUInt16BE(hhea + 34);
    for (let i = 0; i < nh; i++) this.widths.push(b.readUInt16BE(hmtx + i * 4));
    // The Windows Unicode (3,1) subtable, format 4.
    let sub = -1;
    for (let i = 0, n = b.readUInt16BE(cmap + 2); i < n; i++) {
      const pid = b.readUInt16BE(cmap + 4 + i * 8), eid = b.readUInt16BE(cmap + 6 + i * 8), off = b.readUInt32BE(cmap + 8 + i * 8);
      if (b.readUInt16BE(cmap + off) === 4 && (pid === 3 && eid === 1 || pid === 0)) { sub = cmap + off; if (pid === 3) break; }
    }
    if (sub < 0) throw new Error('the font has no Unicode character map');
    const segs = b.readUInt16BE(sub + 6) / 2;
    const ends = sub + 14, starts = ends + segs * 2 + 2, deltas = starts + segs * 2, ranges = deltas + segs * 2;
    for (let s = 0; s < segs; s++) {
      const end = b.readUInt16BE(ends + s * 2), start = b.readUInt16BE(starts + s * 2), delta = b.readInt16BE(deltas + s * 2), ro = b.readUInt16BE(ranges + s * 2);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let g: number;
        if (ro === 0) g = (c + delta) & 0xffff;
        else { const at = ranges + s * 2 + ro + (c - start) * 2; g = b.readUInt16BE(at); if (g) g = (g + delta) & 0xffff; }
        if (g) this.cmap.set(c, g);
      }
    }
  }

  has(cp: number) { return this.cmap.has(cp); }
  glyph(cp: number) { return this.cmap.get(cp) ?? 0; }
  advance(gid: number) { return this.widths[Math.min(gid, this.widths.length - 1)] * 1000 / this.unitsPerEm; }
  /** Width of a string (already in visual order and shaped) in points. */
  width(s: string, size: number) { let w = 0; for (const ch of s) w += this.advance(this.glyph(ch.codePointAt(0)!)); return w * size / 1000; }
  /** The string as a PDF hex string of glyph numbers, remembering what was used. */
  hex(s: string) {
    let h = '';
    for (const ch of s) { const g = this.glyph(ch.codePointAt(0)!); if (!this.used.has(g)) this.used.set(g, ch); h += g.toString(16).padStart(4, '0'); }
    return `<${h}>`;
  }

  /** The PDF objects for the font: Type0, CIDFontType2, descriptor, font file, ToUnicode. `ref(i)` numbers them from the first. */
  objects(ref: (i: number) => string): string[] {
    const s = 1000 / this.unitsPerEm, sc = (v: number) => Math.round(v * s);
    const gids = [...this.used.keys()].sort((a, b) => a - b);
    const w = gids.map((g) => `${g} [${Math.round(this.advance(g))}]`).join(' ');
    const file = deflateSync(this.bytes);
    const hex4 = (n: number) => n.toString(16).padStart(4, '0');
    const utf16 = (t: string) => Buffer.from(t, 'utf16le').swap16().toString('hex');
    const bf = gids.map((g) => `<${hex4(g)}> <${utf16(this.used.get(g)!)}>`);
    const chunks: string[] = [];
    for (let i = 0; i < bf.length; i += 100) chunks.push(`${bf.slice(i, i + 100).length} beginbfchar\n${bf.slice(i, i + 100).join('\n')}\nendbfchar`);
    const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${chunks.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`;
    return [
      `<< /Type /Font /Subtype /Type0 /BaseFont /${this.name} /Encoding /Identity-H /DescendantFonts [${ref(1)}] /ToUnicode ${ref(4)} >>`,
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${this.name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${ref(2)} /CIDToGIDMap /Identity /DW 500 /W [${w}] >>`,
      `<< /Type /FontDescriptor /FontName /${this.name} /Flags 4 /FontBBox [${this.bbox.map(sc).join(' ')}] /ItalicAngle 0 /Ascent ${sc(this.ascent)} /Descent ${sc(this.descent)} /CapHeight ${sc(this.capHeight)} /StemV 80 /FontFile2 ${ref(3)} >>`,
      `STREAM:<< /Length ${file.length} /Length1 ${this.bytes.length} /Filter /FlateDecode >>:${file.toString('latin1')}`,
      `STREAM:<< /Length ${Buffer.byteLength(cmap, 'latin1')} >>:${cmap}`,
    ];
  }
}

const FONT_DIR = new URL('./fonts/', import.meta.url);
let regular: Buffer | null = null, bold: Buffer | null = null;
/** A fresh Arabic font (regular or bold) for one document: it tracks the glyphs that document uses. */
export function arabicFont(isBold: boolean): TtfFont {
  const file = isBold ? (bold ??= readFileSync(new URL('NotoSansArabic-Bold.ttf', FONT_DIR))) : (regular ??= readFileSync(new URL('NotoSansArabic-Regular.ttf', FONT_DIR)));
  return new TtfFont(isBold ? 'NotoSansArabic-Bold' : 'NotoSansArabic-Regular', file);
}
