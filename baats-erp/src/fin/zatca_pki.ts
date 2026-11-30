import { createHash, createPrivateKey, createPublicKey, createSign, createVerify, generateKeyPairSync, randomBytes, X509Certificate, type KeyObject } from 'node:crypto';
import { ValidationError } from '../core/errors.ts';
import * as der from '../core/der.ts';

/**
 * Keys, signing requests and certificates for ZATCA e-invoicing.
 *
 * Each e-invoicing unit (ZATCA calls it an EGS unit) has its own secp256k1 key.
 * Its certificate signing request carries what ZATCA asks for: the country,
 * organisation, branch and a common name, the certificate template name of the
 * environment, and in the subject alternative name the unit's serial number
 * (1-maker|2-model|3-serial), the VAT number, the invoice types the unit issues
 * (1100 = standard and simplified), the address and the industry.
 */

export type ZatcaEnv = 'sandbox' | 'simulation' | 'production' | 'standin';
export const TEMPLATE: Record<ZatcaEnv, string> = {
  sandbox: 'TSTZATCA-Code-Signing', simulation: 'PREZATCA-Code-Signing', production: 'ZATCA-Code-Signing', standin: 'TSTZATCA-Code-Signing',
};

export interface CsrInput {
  env: ZatcaEnv;
  commonName: string; organisation: string; branch: string;
  serial: string; vatNumber: string; invoiceTypes: string; address: string; industry: string;
}

export function newKey(): { privatePem: string; publicDer: Buffer } {
  const k = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  return { privatePem: k.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, publicDer: k.publicKey.export({ type: 'spki', format: 'der' }) as Buffer };
}

const signDer = (key: KeyObject | string, data: Buffer) => createSign('sha256').update(data).sign({ key: typeof key === 'string' ? createPrivateKey(key) : key, dsaEncoding: 'der' });
const pem = (label: string, b: Buffer) => `-----BEGIN ${label}-----\n${b.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')}\n-----END ${label}-----\n`;
export const unpem = (s: string) => Buffer.from(s.replace(/-----[A-Z ]+-----/g, '').replace(/\s/g, ''), 'base64');

/** The signing request, PEM. */
export function makeCsr(privatePem: string, c: CsrInput): string {
  const key = createPrivateKey(privatePem);
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' }) as Buffer;
  const subject = der.name([[der.OID.C, 'SA'], [der.OID.OU, c.branch], [der.OID.O, c.organisation], [der.OID.CN, c.commonName]]);
  const san = der.seq(der.ctx(4, der.name([[der.OID.SN, c.serial], [der.OID.UID, c.vatNumber], [der.OID.title, c.invoiceTypes],
    [der.OID.registeredAddress, c.address], [der.OID.businessCategory, c.industry]])));
  const exts = der.seq(
    der.seq(der.oid(der.OID.certificateTemplateName), der.octets(der.printable(TEMPLATE[c.env]))),
    der.seq(der.oid(der.OID.subjectAltName), der.octets(san)),
  );
  const info = der.seq(der.int(0), subject, spki, der.ctx(0, der.seq(der.oid(der.OID.extensionRequest), der.set(exts))));
  const csr = der.seq(info, der.seq(der.oid(der.OID.ecdsaSha256)), der.bits(signDer(key, info)));
  return pem('CERTIFICATE REQUEST', csr);
}

export interface CsrDetails { subject: [string, string][]; san: [string, string][]; template: string | null; spki: Buffer; valid: boolean }

/** Read a signing request back, checking its signature. */
export function readCsr(csrPem: string): CsrDetails {
  const root = der.parse(unpem(csrPem));
  const [info, , sig] = root.children!;
  const [, subject, spki, attrs] = info.children!;
  let template: string | null = null, san: [string, string][] = [];
  const req = attrs?.children?.find((a) => der.readOid(a.children![0].body) === der.OID.extensionRequest);
  for (const e of req?.children?.[1].children?.[0].children ?? []) {
    const id = der.readOid(e.children![0].body);
    const inner = der.parse(e.children!.at(-1)!.body);
    if (id === der.OID.certificateTemplateName) template = inner.body.toString('ascii');
    if (id === der.OID.subjectAltName) san = der.readName(inner.children![0].children![0]);
  }
  const pub = createPublicKey({ key: spki.raw, format: 'der', type: 'spki' });
  const valid = createVerify('sha256').update(info.raw).verify({ key: pub, dsaEncoding: 'der' }, sig.body.subarray(1));
  return { subject: der.readName(subject), san, template, spki: spki.raw, valid };
}

/** Issue a certificate for a request (the stand-in authority does this; ZATCA does it for real). */
export function issueCertificate(caPem: string, caName: [string, string][], csrPem: string, opts: { days: number; serial?: Buffer; now?: Date }): string {
  const c = readCsr(csrPem);
  if (!c.valid) throw new ValidationError('the signing request signature does not check out');
  return issueFor(caPem, caName, c, opts);
}

export function issueFor(caPem: string, caName: [string, string][], c: Omit<CsrDetails, 'valid'>, opts: { days: number; serial?: Buffer; now?: Date }): string {
  const now = opts.now ?? new Date();
  const until = new Date(now.getTime() + opts.days * 86_400_000);
  const san = der.seq(der.ctx(4, der.name(c.san)));
  const exts = der.seq(
    der.seq(der.oid(der.OID.subjectAltName), der.octets(san)),
    der.seq(der.oid(der.OID.keyUsage), der.bool(true), der.octets(der.tlv(0x03, Buffer.from([0x07, 0x80])))), // digitalSignature
    ...(c.template ? [der.seq(der.oid(der.OID.certificateTemplateName), der.octets(der.printable(c.template)))] : []),
  );
  const tbs = der.seq(der.ctx(0, der.int(2)), der.int(opts.serial ?? randomBytes(10)), der.seq(der.oid(der.OID.ecdsaSha256)), der.name(caName),
    der.seq(der.time(now), der.time(until)), der.name(c.subject), c.spki, der.ctx(3, exts));
  const cert = der.seq(tbs, der.seq(der.oid(der.OID.ecdsaSha256)), der.bits(signDer(caPem, tbs)));
  return cert.toString('base64');
}

/** Subject, alternative name, template and key of a certificate. */
export function certDetails(certB64: string): Omit<CsrDetails, 'valid'> {
  const tbs = der.parse(Buffer.from(certB64, 'base64')).children![0].children!;
  const off = tbs[0].tag === 0xa0 ? 1 : 0;
  const exts = tbs[6 + off]?.children?.[0].children ?? [];
  let san: [string, string][] = [], template: string | null = null;
  for (const e of exts) {
    const id = der.readOid(e.children![0].body), inner = der.parse(e.children!.at(-1)!.body);
    if (id === der.OID.subjectAltName) san = der.readName(inner.children![0].children![0]);
    if (id === der.OID.certificateTemplateName) template = inner.body.toString('ascii');
  }
  return { subject: der.readName(tbs[4 + off]), san, template, spki: tbs[5 + off].raw };
}

export interface CertInfo {
  /** The certificate as ZATCA hands it out: base64 DER, no PEM lines. */
  base64: string;
  /** "CN=..., DC=..." with the most specific part first, as XAdES IssuerSerial wants. */
  issuer: string;
  serialDecimal: string;
  publicKeyDer: Buffer;
  /** The issuer's signature over the certificate (QR field 9). */
  signature: Buffer;
  notAfter: Date;
  x509: X509Certificate;
}

export function certInfo(b64: string): CertInfo {
  const raw = Buffer.from(b64.replace(/\s/g, ''), 'base64');
  const x = new X509Certificate(raw);
  const root = der.parse(raw);
  const issuerNode = root.children![0].children!.find((_, i, a) => a[0].tag === 0xa0 ? i === 3 : i === 2)!;
  const issuer = der.readName(issuerNode).reverse().map(([o, v]) => `${Object.entries(der.OID).find(([, x]) => x === o)?.[0] ?? o}=${v}`).join(', ');
  return {
    base64: raw.toString('base64'), issuer, serialDecimal: BigInt('0x' + x.serialNumber).toString(10),
    publicKeyDer: x.publicKey.export({ type: 'spki', format: 'der' }) as Buffer,
    signature: root.children![2].body.subarray(1), notAfter: new Date(x.validTo), x509: x,
  };
}

/** ZATCA's digest of the certificate in the signed properties: base64 of the hex SHA-256 of the base64 text. */
export const certDigest = (b64: string) => Buffer.from(createHash('sha256').update(b64).digest('hex')).toString('base64');

/** The ECDSA signature over the invoice hash (its bytes), base64. */
export const signHash = (privatePem: string, hashB64: string) => signDer(privatePem, Buffer.from(hashB64, 'base64')).toString('base64');
export const verifyHash = (publicKey: KeyObject, hashB64: string, sigB64: string) =>
  createVerify('sha256').update(Buffer.from(hashB64, 'base64')).verify({ key: publicKey, dsaEncoding: 'der' }, Buffer.from(sigB64, 'base64'));
