/**
 * Just enough ASN.1 DER to write certificate signing requests and certificates,
 * and to read them back: no library. Values are Buffers of whole TLVs.
 */

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const b: number[] = [];
  for (let x = n; x > 0; x = Math.floor(x / 256)) b.unshift(x & 0xff);
  return Buffer.from([0x80 | b.length, ...b]);
}
export const tlv = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
export const seq = (...xs: Buffer[]) => tlv(0x30, Buffer.concat(xs));
export const set = (...xs: Buffer[]) => tlv(0x31, Buffer.concat(xs));
export const ctx = (n: number, body: Buffer, constructed = true) => tlv((constructed ? 0xa0 : 0x80) | n, body);
export const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));
export const printable = (s: string) => tlv(0x13, Buffer.from(s, 'ascii'));
export const octets = (b: Buffer) => tlv(0x04, b);
export const bits = (b: Buffer) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
export const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
export const NULL = Buffer.from([0x05, 0x00]);

export function int(v: number | bigint | Buffer): Buffer {
  let b: Buffer;
  if (Buffer.isBuffer(v)) b = v;
  else {
    let x = BigInt(v); const out: number[] = [];
    do { out.unshift(Number(x & 0xffn)); x >>= 8n; } while (x > 0n);
    b = Buffer.from(out);
  }
  let i = 0; while (i < b.length - 1 && b[i] === 0 && !(b[i + 1] & 0x80)) i++;
  b = b.subarray(i);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

export function oid(dotted: string): Buffer {
  const p = dotted.split('.').map(Number);
  const out: number[] = [p[0] * 40 + p[1]];
  for (const n of p.slice(2)) {
    const enc: number[] = [n & 0x7f];
    for (let x = Math.floor(n / 128); x > 0; x = Math.floor(x / 128)) enc.unshift(0x80 | (x & 0x7f));
    out.push(...enc);
  }
  return tlv(0x06, Buffer.from(out));
}

export function time(d: Date): Buffer {
  const s = d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(s.slice(2) + 'Z')) : tlv(0x18, Buffer.from(s + 'Z'));
}

export interface Node { tag: number; start: number; header: number; length: number; raw: Buffer; body: Buffer; children?: Node[] }

/** Parse one DER element (and its children when it is constructed). */
export function parse(buf: Buffer, at = 0): Node {
  const tag = buf[at];
  let l = buf[at + 1], h = 2;
  if (l & 0x80) { const k = l & 0x7f; l = 0; for (let i = 0; i < k; i++) l = l * 256 + buf[at + 2 + i]; h += k; }
  if (at + h + l > buf.length) throw new Error('truncated DER');
  const node: Node = { tag, start: at, header: h, length: l, raw: buf.subarray(at, at + h + l), body: buf.subarray(at + h, at + h + l) };
  if (tag & 0x20) {
    node.children = [];
    for (let p = at + h; p < at + h + l;) { const c = parse(buf, p); node.children.push(c); p += c.raw.length; }
  }
  return node;
}

export function readOid(body: Buffer): string {
  const out = [Math.floor(body[0] / 40), body[0] % 40];
  let n = 0;
  for (const b of body.subarray(1)) { n = n * 128 + (b & 0x7f); if (!(b & 0x80)) { out.push(n); n = 0; } }
  return out.join('.');
}

export const OID = {
  ecPublicKey: '1.2.840.10045.2.1', secp256k1: '1.3.132.0.10', ecdsaSha256: '1.2.840.10045.4.3.2',
  C: '2.5.4.6', O: '2.5.4.10', OU: '2.5.4.11', CN: '2.5.4.3', SN: '2.5.4.4', title: '2.5.4.12', registeredAddress: '2.5.4.26', businessCategory: '2.5.4.15',
  UID: '0.9.2342.19200300.100.1.1', DC: '0.9.2342.19200300.100.1.25',
  extensionRequest: '1.2.840.113549.1.9.14', subjectAltName: '2.5.29.17', keyUsage: '2.5.29.15', basicConstraints: '2.5.29.19',
  certificateTemplateName: '1.3.6.1.4.1.311.20.2',
};

/** A distinguished name from [OID, value] pairs, one attribute to each RDN. */
export function name(attrs: [string, string][]): Buffer {
  return seq(...attrs.map(([o, v]) => set(seq(oid(o), o === OID.C ? printable(v) : utf8(v)))));
}

/** Read a name back as [OID, value] pairs. */
export function readName(n: Node): [string, string][] {
  return (n.children ?? []).flatMap((rdn) => (rdn.children ?? []).map((a) => [readOid(a.children![0].body), a.children![1].body.toString('utf8')] as [string, string]));
}
