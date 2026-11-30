import { createHash, createPublicKey } from 'node:crypto';
import { EXT_MARK, SIG_MARK, qrBlock, qrTlv, readQrRaw, zatcaXml, type ZatcaModel } from './zatca.ts';
import { certDigest, certInfo, signHash, verifyHash, type CertInfo } from './zatca_pki.ts';

/**
 * ZATCA phase 2 cryptographic stamp: an enveloped XAdES signature in the UBL
 * extensions, made with the unit's key and the certificate (CSID) ZATCA issued
 * to it, and a QR code with nine fields (the last four: the invoice hash, the
 * signature, the public key and, for the certificate, ZATCA's signature on it).
 *
 * The invoice hash is SHA-256 over the canonical invoice without the UBL
 * extensions, the cac:Signature and the QR code. The XML is written already in
 * canonical form (escaping, attribute order, no empty-element shorthand), so the
 * canonical text is the written text with the XML declaration and those three
 * elements cut out (the whitespace around them stays, as the XPath transforms
 * leave it).
 */

const I = (n: number) => '  '.repeat(n);
const NS = {
  sig: 'urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2',
  sac: 'urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2',
  sbc: 'urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2',
  ds: 'http://www.w3.org/2000/09/xmldsig#', xades: 'http://uri.etsi.org/01903/v1.3.2#',
};
const SHA256 = 'http://www.w3.org/2001/04/xmlenc#sha256';

const cut = (xml: string, open: RegExp, close: string) => {
  const m = open.exec(xml);
  if (!m) return xml;
  const end = xml.indexOf(close, m.index);
  return end < 0 ? xml : xml.slice(0, m.index) + xml.slice(end + close.length);
};

/** The canonical text ZATCA hashes. */
export function pureInvoice(xml: string): string {
  let s = xml.replace(/^<\?xml[^>]*\?>\n?/, '').replace(/\n$/, '');
  s = cut(s, /<ext:UBLExtensions>/, '</ext:UBLExtensions>');
  s = cut(s, /<cac:Signature>/, '</cac:Signature>');
  s = cut(s, /<cac:AdditionalDocumentReference>\s*<cbc:ID>QR<\/cbc:ID>/, '</cac:AdditionalDocumentReference>');
  return s;
}
export const stampedHash = (xml: string) => createHash('sha256').update(pureInvoice(xml), 'utf8').digest('base64');
export const isStamped = (xml: string) => xml.includes('<ext:UBLExtensions>');

/** The signed properties, as they are digested (each ds element declares its namespace, as exclusive canonical XML writes it). */
function signedProperties(signingTime: string, cert: CertInfo, forDigest: boolean): string {
  const ds = forDigest ? ` xmlns:ds="${NS.ds}"` : '';
  const b = 9;
  return [
    `${I(b)}<xades:SignedProperties${forDigest ? ` xmlns:xades="${NS.xades}"` : ''} Id="xadesSignedProperties">`,
    `${I(b + 1)}<xades:SignedSignatureProperties>`,
    `${I(b + 2)}<xades:SigningTime>${signingTime}</xades:SigningTime>`,
    `${I(b + 2)}<xades:SigningCertificate>`,
    `${I(b + 3)}<xades:Cert>`,
    `${I(b + 4)}<xades:CertDigest>`,
    `${I(b + 5)}<ds:DigestMethod${ds} Algorithm="${SHA256}"></ds:DigestMethod>`,
    `${I(b + 5)}<ds:DigestValue${ds}>${certDigest(cert.base64)}</ds:DigestValue>`,
    `${I(b + 4)}</xades:CertDigest>`,
    `${I(b + 4)}<xades:IssuerSerial>`,
    `${I(b + 5)}<ds:X509IssuerName${ds}>${cert.issuer.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</ds:X509IssuerName>`,
    `${I(b + 5)}<ds:X509SerialNumber${ds}>${cert.serialDecimal}</ds:X509SerialNumber>`,
    `${I(b + 4)}</xades:IssuerSerial>`,
    `${I(b + 3)}</xades:Cert>`,
    `${I(b + 2)}</xades:SigningCertificate>`,
    `${I(b + 1)}</xades:SignedSignatureProperties>`,
    `${I(b)}</xades:SignedProperties>`,
  ].join('\n');
}
/** ZATCA's digest of the signed properties: base64 of the hex SHA-256. */
export const propertiesDigest = (signingTime: string, cert: CertInfo) =>
  Buffer.from(createHash('sha256').update(signedProperties(signingTime, cert, true)).digest('hex')).toString('base64');

function extensions(hash: string, signature: string, signingTime: string, cert: CertInfo): string {
  const x = [
    `${I(1)}<ext:UBLExtensions>`,
    `${I(2)}<ext:UBLExtension>`,
    `${I(3)}<ext:ExtensionURI>urn:oasis:names:specification:ubl:dsig:enveloped:xades</ext:ExtensionURI>`,
    `${I(3)}<ext:ExtensionContent>`,
    `${I(4)}<sig:UBLDocumentSignatures xmlns:sig="${NS.sig}" xmlns:sac="${NS.sac}" xmlns:sbc="${NS.sbc}">`,
    `${I(5)}<sac:SignatureInformation>`,
    `${I(6)}<cbc:ID>urn:oasis:names:specification:ubl:signature:1</cbc:ID>`,
    `${I(6)}<sbc:ReferencedSignatureID>urn:oasis:names:specification:ubl:signature:Invoice</sbc:ReferencedSignatureID>`,
    `${I(6)}<ds:Signature xmlns:ds="${NS.ds}" Id="signature">`,
    `${I(7)}<ds:SignedInfo>`,
    `${I(8)}<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2006/12/xml-c14n11"></ds:CanonicalizationMethod>`,
    `${I(8)}<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"></ds:SignatureMethod>`,
    `${I(8)}<ds:Reference Id="invoiceSignedData" URI="">`,
    `${I(9)}<ds:Transforms>`,
    ...['not(//ancestor-or-self::ext:UBLExtensions)', 'not(//ancestor-or-self::cac:Signature)', "not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID='QR'])"].flatMap((xp) => [
      `${I(10)}<ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116">`,
      `${I(11)}<ds:XPath>${xp}</ds:XPath>`,
      `${I(10)}</ds:Transform>`]),
    `${I(10)}<ds:Transform Algorithm="http://www.w3.org/2006/12/xml-c14n11"></ds:Transform>`,
    `${I(9)}</ds:Transforms>`,
    `${I(9)}<ds:DigestMethod Algorithm="${SHA256}"></ds:DigestMethod>`,
    `${I(9)}<ds:DigestValue>${hash}</ds:DigestValue>`,
    `${I(8)}</ds:Reference>`,
    `${I(8)}<ds:Reference Type="http://www.w3.org/2000/09/xmldsig#SignatureProperties" URI="#xadesSignedProperties">`,
    `${I(9)}<ds:DigestMethod Algorithm="${SHA256}"></ds:DigestMethod>`,
    `${I(9)}<ds:DigestValue>${propertiesDigest(signingTime, cert)}</ds:DigestValue>`,
    `${I(8)}</ds:Reference>`,
    `${I(7)}</ds:SignedInfo>`,
    `${I(7)}<ds:SignatureValue>${signature}</ds:SignatureValue>`,
    `${I(7)}<ds:KeyInfo>`,
    `${I(8)}<ds:X509Data>`,
    `${I(9)}<ds:X509Certificate>${cert.base64}</ds:X509Certificate>`,
    `${I(8)}</ds:X509Data>`,
    `${I(7)}</ds:KeyInfo>`,
    `${I(7)}<ds:Object>`,
    `${I(8)}<xades:QualifyingProperties xmlns:xades="${NS.xades}" Target="signature">`,
    signedProperties(signingTime, cert, false),
    `${I(8)}</xades:QualifyingProperties>`,
    `${I(7)}</ds:Object>`,
    `${I(6)}</ds:Signature>`,
    `${I(5)}</sac:SignatureInformation>`,
    `${I(4)}</sig:UBLDocumentSignatures>`,
    `${I(3)}</ext:ExtensionContent>`,
    `${I(2)}</ext:UBLExtension>`,
    `${I(1)}</ext:UBLExtensions>`,
  ];
  return x.join('\n');
}
const SIGNATURE_REF = `${I(1)}<cac:Signature>\n${I(2)}<cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice</cbc:ID>\n${I(2)}<cbc:SignatureMethod>urn:oasis:names:specification:ubl:dsig:enveloped:xades</cbc:SignatureMethod>\n${I(1)}</cac:Signature>`;

export interface Signer { privatePem: string; certificate: string }
const a2 = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

/** Write the stamped invoice: hash, sign, then fill in the extensions, the QR code and the signature reference. */
export function stampZatca(m: ZatcaModel, ids: { uuid: string; counter: number; pih: string; time: string }, signer: Signer) {
  const cert = certInfo(signer.certificate);
  const base = zatcaXml(m, ids, true);
  const fill = (ext: string, qr: string) => base.replace(EXT_MARK, ext).replace('<!--QR-->', qrBlock(qr)).replace(SIG_MARK, SIGNATURE_REF);
  const hash = stampedHash(fill(`${I(1)}<ext:UBLExtensions></ext:UBLExtensions>`, ''));
  const signature = signHash(signer.privatePem, hash);
  const signingTime = `${m.date}T${ids.time}`;
  const qr = qrTlv([m.seller.name, m.seller.vat ?? '', signingTime, a2(m.totals.totalSar), a2(m.totals.taxSar), hash, signature, cert.publicKeyDer, cert.signature]);
  const xml = fill(extensions(hash, signature, signingTime, cert), qr);
  return { xml, hash, qr, signature };
}

const tag = (xml: string, name: string) => xml.match(new RegExp(`<${name}[^>]*>([^<]*)</${name}>`))?.[1] ?? null;

/**
 * Check a stamped invoice as ZATCA would: the hash in the signature is the
 * invoice's, the signature verifies with the certificate's key, the certificate
 * digest and the signed-properties digest match, and the QR code carries the
 * same hash, signature and key.
 */
export function checkStamp(xml: string): { hash: string; problems: string[]; cert: CertInfo | null } {
  const problems: string[] = [];
  const hash = stampedHash(xml);
  const b64 = tag(xml, 'ds:X509Certificate');
  if (!b64) return { hash, problems: ['the invoice has no signing certificate'], cert: null };
  let cert: CertInfo;
  try { cert = certInfo(b64); } catch { return { hash, problems: ['the signing certificate cannot be read'], cert: null }; }
  const digests = [...xml.matchAll(/<ds:DigestValue>([^<]*)<\/ds:DigestValue>/g)].map((x) => x[1]);
  if (digests[0] !== hash) problems.push('the invoice hash in the signature does not match the invoice');
  const sig = tag(xml, 'ds:SignatureValue') ?? '';
  if (!verifyHash(createPublicKey({ key: cert.publicKeyDer, format: 'der', type: 'spki' }), hash, sig)) problems.push('the signature does not verify with the certificate');
  const time = tag(xml, 'xades:SigningTime') ?? '';
  if (digests[1] !== propertiesDigest(time, cert)) problems.push('the signed properties digest does not match');
  if (digests[2] !== certDigest(cert.base64)) problems.push('the certificate digest does not match');
  const qrB64 = xml.match(/<cbc:ID>QR<\/cbc:ID>\s*<cac:Attachment>\s*<cbc:EmbeddedDocumentBinaryObject[^>]*>([^<]*)</)?.[1];
  if (!qrB64) problems.push('the invoice has no QR code');
  else {
    const f = readQrRaw(qrB64);
    if (f[5]?.toString('utf8') !== hash) problems.push('the QR code does not carry the invoice hash');
    if (f[6]?.toString('utf8') !== sig) problems.push('the QR code does not carry the signature');
    if (!f[7]?.equals(cert.publicKeyDer)) problems.push('the QR code does not carry the public key');
  }
  return { hash, problems, cert };
}
