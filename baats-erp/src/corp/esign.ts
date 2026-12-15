import { randomBytes } from 'node:crypto';
import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Db, type Tx } from '../core/db.ts';
import { authorize, unitScope } from '../iam/authz.ts';
import { sha256 } from '../iam/crypto.ts';
import { checkAddress, mailReady, queue } from '../int/mail.ts';
import { Doc, H, M, W, wrap } from '../fin/invoicepdf.ts';
import { addSystemDocument, download } from './dms.ts';

/**
 * Electronic signature of documents, inside BAATS. A document's current version
 * is sent to one or more people, who sign in the order given: each gets a link
 * by email (or from the sender), opens the document on the BAATS signing page,
 * and signs by typing their name and agreeing. BAATS records when, from which
 * address and browser, and the SHA-256 of the exact file signed. When everyone
 * has signed, a signature certificate (PDF) is kept beside the document, and
 * the sender is told. This is a simple electronic signature (eIDAS article 3(10),
 * UAE Federal Decree-Law 46 of 2021 article 18): it does not use a qualified
 * certificate, so documents that the law requires to be signed with one, or in
 * wet ink, still need that.
 */

const DAYS = 30;
const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const tenantOf = (s: string) => { const t = s.split('.')[0]; return /^[0-9a-f-]{36}$/.test(t) ? t : null; };

export interface SignerInput { name: string; email: string }

async function newLink(tx: Tx, signerId: string, signBase: string): Promise<string> {
  const tenant = (await one(tx, 'SELECT app.tenant() AS t')).t as string;
  const token = `${tenant}.sg_${randomBytes(30).toString('base64url')}`;
  await tx.query('UPDATE dms.signature_signers SET token_hash = $2 WHERE id = $1', [signerId, sha256(token)]);
  return `${signBase.replace(/\/$/, '')}/sign/#t=${token}`;
}

/** Email the link when mail is set up; the sender can always copy it instead. */
async function invite(tx: Tx, userId: string | null, r: Record<string, any>, s: Record<string, any>, url: string): Promise<boolean> {
  if (!(await mailReady(tx))) return false;
  const from = await one(tx, 'SELECT display_name FROM iam.users WHERE id = $1', [r.created_by]);
  await queue(tx, userId, { kind: 'esign.invite', entityType: 'dms.signature_request', entityId: r.id, to: [s.email],
    subject: `Please sign: ${r.title}`,
    text: `Dear ${s.name},\n\n${from?.display_name ?? 'BAATS'} asks you to sign "${r.title}".${r.message ? `\n\n${r.message}` : ''}\n\nOpen the document and sign here (the link is for you only, until ${new Date(r.expires_at).toISOString().slice(0, 10)}):\n${url}\n` });
  return true;
}

async function readableDoc(tx: Tx, ctx: Ctx, documentId: string) {
  const d = await one(tx, 'SELECT * FROM dms.documents WHERE id = $1', [documentId]);
  if (!d) throw new NotFoundError('document');
  await authorize(tx, ctx, 'dms.read', { unitId: d.unit_id });
  if (d.confidential) await authorize(tx, ctx, 'dms.confidential', { unitId: d.unit_id });
  await authorize(tx, ctx, 'dms.sign.send', { unitId: d.unit_id });
  return d;
}

export async function sendForSignature(tx: Tx, ctx: Ctx, documentId: string, input: { title?: string; message?: string; signers: SignerInput[]; expiresInDays?: number; signBase: string }) {
  const d = await readableDoc(tx, ctx, documentId);
  if (d.status !== 'active') throw new ValidationError('the document is archived');
  if (!input.signers?.length) throw new ValidationError('give at least one person to sign');
  if (input.signers.length > 10) throw new ValidationError('at most 10 people sign one document');
  const signers = input.signers.map((s) => ({ name: String(s.name ?? '').trim(), email: checkAddress(String(s.email ?? '').trim(), `email address of ${s.name}`) }));
  if (signers.some((s) => norm(s.name).length < 2)) throw new ValidationError('each signer needs a name (they type it to sign)');
  if (new Set(signers.map((s) => s.email.toLowerCase())).size !== signers.length) throw new ValidationError('each person signs once');
  const days = input.expiresInDays ?? DAYS;
  if (!(days >= 1 && days <= 90)) throw new ValidationError('the links last between 1 and 90 days');
  const v = await one(tx, 'SELECT version, sha256, file_name FROM dms.versions WHERE document_id = $1 AND version = $2', [d.id, d.current_version]);
  if (await one(tx, `SELECT 1 FROM dms.signature_requests WHERE document_id = $1 AND version = $2 AND status = 'sent'`, [d.id, v.version])) {
    throw new ConflictError('this version is already out for signature');
  }
  const r = await one(tx, `INSERT INTO dms.signature_requests (tenant_id, document_id, version, sha256, title, message, expires_at, created_by)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, now() + make_interval(days => $6), $7) RETURNING *`,
  [d.id, v.version, v.sha256, input.title?.trim() || d.title, input.message?.trim() || null, days, ctx.userId]);
  for (const [i, s] of signers.entries()) {
    await tx.query(`INSERT INTO dms.signature_signers (tenant_id, request_id, position, name, email, status) VALUES (app.tenant(), $1, $2, $3, $4, $5)`,
      [r.id, i + 1, s.name, s.email, i === 0 ? 'pending' : 'waiting']);
  }
  const first = await one(tx, 'SELECT * FROM dms.signature_signers WHERE request_id = $1 AND position = 1', [r.id]);
  const url = await newLink(tx, first.id, input.signBase);
  const emailed = await invite(tx, ctx.userId, r, first, url);
  return { ...(await getRequest(tx, ctx, r.id)), link: { signer: first.name, email: first.email, url, emailed } };
}

export async function getRequest(tx: Tx, ctx: Ctx, id: string) {
  const r = await one(tx, `SELECT r.*, d.title AS document_title, d.unit_id FROM dms.signature_requests r JOIN dms.documents d ON d.id = r.document_id WHERE r.id = $1`, [id]);
  if (!r) throw new NotFoundError('signature request');
  await readableDoc(tx, ctx, r.document_id);
  await expireIfDue(tx, r);
  r.signers = await many(tx, `SELECT id, position, name, email, status, typed_name, signed_at, viewed_at, ip, decline_reason FROM dms.signature_signers
      WHERE request_id = $1 ORDER BY position`, [id]);
  return r;
}

export async function listRequests(tx: Tx, ctx: Ctx, f: { documentId?: string; status?: string } = {}) {
  const s = await unitScope(tx, ctx.userId!, 'dms.read', 'd.unit_id', 1);
  const c = await unitScope(tx, ctx.userId!, 'dms.confidential', 'd.unit_id', 2);
  await tx.query(`UPDATE dms.signature_requests SET status = 'expired' WHERE status = 'sent' AND expires_at < now()`);
  return many(tx, `SELECT r.id, r.document_id, d.title AS document_title, r.title, r.version, r.status, r.created_at, r.expires_at, r.completed_at, r.certificate_document_id,
      (SELECT count(*)::int FROM dms.signature_signers x WHERE x.request_id = r.id) AS signers,
      (SELECT count(*)::int FROM dms.signature_signers x WHERE x.request_id = r.id AND x.status = 'signed') AS signed,
      (SELECT x.name FROM dms.signature_signers x WHERE x.request_id = r.id AND x.status = 'pending') AS waiting_for
    FROM dms.signature_requests r JOIN dms.documents d ON d.id = r.document_id
   WHERE ${s.sql} AND (NOT d.confidential OR ${c.sql}) AND ($3::uuid IS NULL OR r.document_id = $3) AND ($4::text IS NULL OR r.status = $4)
   ORDER BY r.created_at DESC LIMIT 300`, [s.param, c.param, f.documentId ?? null, f.status ?? null]);
}

async function expireIfDue(tx: Tx, r: Record<string, any>) {
  if (r.status === 'sent' && new Date(r.expires_at) < new Date()) {
    await tx.query(`UPDATE dms.signature_requests SET status = 'expired' WHERE id = $1`, [r.id]);
    await tx.query('UPDATE dms.signature_signers SET token_hash = NULL WHERE request_id = $1', [r.id]);
    r.status = 'expired';
  }
}

/** A new link for the person whose turn it is (the old one stops working). */
export async function resendLink(tx: Tx, ctx: Ctx, requestId: string, signBase: string) {
  const r = await getRequest(tx, ctx, requestId);
  if (r.status !== 'sent') throw new ConflictError(`the request is ${r.status}`);
  const s = await one(tx, `SELECT * FROM dms.signature_signers WHERE request_id = $1 AND status = 'pending'`, [requestId]);
  const url = await newLink(tx, s.id, signBase);
  return { signer: s.name, email: s.email, url, emailed: await invite(tx, ctx.userId, r, s, url) };
}

export async function cancelRequest(tx: Tx, ctx: Ctx, requestId: string) {
  const r = await getRequest(tx, ctx, requestId);
  if (r.status !== 'sent') throw new ConflictError(`the request is ${r.status}`);
  await tx.query(`UPDATE dms.signature_requests SET status = 'cancelled' WHERE id = $1`, [requestId]);
  await tx.query('UPDATE dms.signature_signers SET token_hash = NULL WHERE request_id = $1', [requestId]);
  return { id: requestId, status: 'cancelled' };
}

// --- The signing page (no BAATS account: the link is the key) ------------------------------

async function bySigningToken<T>(db: Db, token: string, fn: (tx: Tx, s: Record<string, any>, r: Record<string, any>) => Promise<T>): Promise<T> {
  const tenantId = tenantOf(token);
  if (!tenantId || !token.slice(tenantId.length + 1).startsWith('sg_')) throw new NotFoundError('signing link');
  return db.withTenant({ tenantId, userId: null }, async (tx) => {
    const s = await one(tx, 'SELECT * FROM dms.signature_signers WHERE token_hash = $1 FOR UPDATE', [sha256(token)]);
    if (!s) throw new NotFoundError('signing link (it was used, replaced or withdrawn)');
    const r = await one(tx, 'SELECT * FROM dms.signature_requests WHERE id = $1 FOR UPDATE', [s.request_id]);
    await expireIfDue(tx, r);
    if (r.status !== 'sent') throw new ConflictError(`this signature request is ${r.status}`);
    return fn(tx, s, r);
  });
}

export async function signerView(db: Db, token: string) {
  return bySigningToken(db, token, async (tx, s, r) => {
    if (!s.viewed_at) await tx.query('UPDATE dms.signature_signers SET viewed_at = now() WHERE id = $1', [s.id]);
    const v = await one(tx, 'SELECT file_name, content_type, size_bytes FROM dms.versions WHERE document_id = $1 AND version = $2', [r.document_id, r.version]);
    const by = await one(tx, `SELECT u.display_name, t.name AS organization FROM iam.users u JOIN platform.tenants t ON t.id = u.tenant_id WHERE u.id = $1`, [r.created_by]);
    const all = await many(tx, 'SELECT position, name, status, signed_at FROM dms.signature_signers WHERE request_id = $1 ORDER BY position', [r.id]);
    return { title: r.title, message: r.message, from: by?.display_name, organization: by?.organization, signer: s.name, email: s.email,
      file: { name: v.file_name, contentType: v.content_type, size: Number(v.size_bytes), sha256: r.sha256 }, expiresAt: r.expires_at, signers: all };
  });
}

export async function signerFile(db: Db, token: string) {
  return bySigningToken(db, token, async (tx, _s, r) => {
    const v = await one(tx, 'SELECT file_name, content_type, content, sha256 FROM dms.versions WHERE document_id = $1 AND version = $2', [r.document_id, r.version]);
    return v as { file_name: string; content_type: string; content: Buffer; sha256: string };
  });
}

export async function sign(db: Db, token: string, input: { typedName: string; agree: boolean; ip?: string; userAgent?: string; signBase: string }) {
  return bySigningToken(db, token, async (tx, s, r) => {
    if (input.agree !== true) throw new ValidationError('tick the box to agree that typing your name is your signature');
    if (norm(input.typedName ?? '') !== norm(s.name)) throw new ValidationError(`type your name as it appears here: ${s.name}`);
    const v = await one(tx, 'SELECT sha256 FROM dms.versions WHERE document_id = $1 AND version = $2', [r.document_id, r.version]);
    if (v.sha256 !== r.sha256) throw new ConflictError('the document has changed since it was sent; ask the sender for a new request');
    await tx.query(`UPDATE dms.signature_signers SET status = 'signed', typed_name = $2, signed_at = now(), ip = $3, user_agent = $4, token_hash = NULL WHERE id = $1`,
      [s.id, String(input.typedName).trim().slice(0, 200), input.ip ?? null, (input.userAgent ?? '').slice(0, 400)]);
    const next = await one(tx, `SELECT * FROM dms.signature_signers WHERE request_id = $1 AND status = 'waiting' ORDER BY position LIMIT 1`, [r.id]);
    if (next) {
      await tx.query(`UPDATE dms.signature_signers SET status = 'pending' WHERE id = $1`, [next.id]);
      const url = await newLink(tx, next.id, input.signBase);
      await invite(tx, null, r, next, url);
      return { status: 'signed', next: next.name };
    }
    const cert = await complete(tx, r);
    return { status: 'completed', certificate: cert };
  });
}

export async function decline(db: Db, token: string, input: { reason: string; ip?: string }) {
  return bySigningToken(db, token, async (tx, s, r) => {
    const reason = String(input.reason ?? '').trim();
    if (reason.length < 3) throw new ValidationError('say why you are not signing, for the sender');
    await tx.query(`UPDATE dms.signature_signers SET status = 'declined', decline_reason = $2, ip = $3, token_hash = NULL WHERE id = $1`, [s.id, reason.slice(0, 1000), input.ip ?? null]);
    await tx.query(`UPDATE dms.signature_requests SET status = 'declined' WHERE id = $1`, [r.id]);
    await tx.query('UPDATE dms.signature_signers SET token_hash = NULL WHERE request_id = $1', [r.id]);
    const sender = await one(tx, 'SELECT email FROM iam.users WHERE id = $1', [r.created_by]);
    if (sender?.email && await mailReady(tx)) {
      await queue(tx, null, { kind: 'esign.declined', entityType: 'dms.signature_request', entityId: r.id, to: [sender.email],
        subject: `Not signed: ${r.title}`, text: `${s.name} (${s.email}) declined to sign "${r.title}":\n\n${reason}\n` });
    }
    return { status: 'declined' };
  });
}

/** Everyone has signed: the certificate goes beside the document, and the sender hears. */
async function complete(tx: Tx, r: Record<string, any>) {
  const d = await one(tx, 'SELECT * FROM dms.documents WHERE id = $1', [r.document_id]);
  const v = await one(tx, 'SELECT file_name, size_bytes FROM dms.versions WHERE document_id = $1 AND version = $2', [r.document_id, r.version]);
  const signers = await many(tx, 'SELECT * FROM dms.signature_signers WHERE request_id = $1 ORDER BY position', [r.id]);
  const by = await one(tx, `SELECT u.display_name, u.email, t.name AS organization FROM iam.users u JOIN platform.tenants t ON t.id = u.tenant_id WHERE u.id = $1`, [r.created_by]);
  const pdf = certificatePdf({ title: r.title, requestId: r.id, file: v.file_name, size: Number(v.size_bytes), version: r.version, sha256: r.sha256,
    organization: by?.organization ?? '', sender: `${by?.display_name ?? ''} <${by?.email ?? ''}>`, sentAt: new Date(r.created_at), signers });
  const cert = await addSystemDocument(tx, r.created_by, { unitId: d.unit_id, title: `Signature certificate: ${r.title}`, category: 'signature_certificate',
    entityType: 'dms.document', entityId: d.id, confidential: d.confidential, fileName: `signature-certificate-${r.id.slice(0, 8)}.pdf`, contentType: 'application/pdf',
    contentBase64: pdf.toString('base64'), note: `Signatures on version ${r.version} (SHA-256 ${r.sha256})` });
  await tx.query(`UPDATE dms.signature_requests SET status = 'completed', completed_at = now(), certificate_document_id = $2 WHERE id = $1`, [r.id, cert.id]);
  if (by?.email && await mailReady(tx)) {
    await queue(tx, null, { kind: 'esign.completed', entityType: 'dms.signature_request', entityId: r.id, to: [by.email],
      subject: `Signed by everyone: ${r.title}`, text: `"${r.title}" is signed by ${signers.map((s) => s.name).join(', ')}. The signature certificate is attached and kept with the document in BAATS.\n`,
      attachments: [{ name: `signature-certificate-${r.id.slice(0, 8)}.pdf`, contentType: 'application/pdf', base64: pdf.toString('base64') }] });
  }
  return cert.id;
}

export function certificatePdf(c: { title: string; requestId: string; file: string; size: number; version: number; sha256: string; organization: string; sender: string;
  sentAt: Date; signers: Record<string, any>[] }): Buffer {
  const doc = new Doc();
  let y = H - M - 10;
  const line = (label: string, value: string) => {
    doc.text(M, y, label, 9, true);
    for (const part of wrap(value, 9, W - 2 * M - 150)) { doc.text(M + 150, y, part, 9); y -= 13; }
    if (y < M + 60) { doc.newPage(); y = H - M; }
  };
  doc.text(M, y, 'Signature certificate', 18, true); y -= 26;
  doc.text(M, y, c.title, 12, true); y -= 22;
  doc.line(M, y + 8, W - M, y + 8);
  line('Request', c.requestId);
  line('Organization', c.organization);
  line('Sent by', `${c.sender} on ${c.sentAt.toISOString().replace('T', ' ').slice(0, 19)} UTC`);
  line('Document', `${c.file} (version ${c.version}, ${c.size} bytes)`);
  line('SHA-256 of the file', c.sha256);
  y -= 8;
  for (const s of c.signers) {
    doc.line(M, y + 8, W - M, y + 8);
    doc.text(M, y - 4, `${s.position}. ${s.name}`, 11, true); y -= 22;
    line('Email', s.email);
    line('Typed name', s.typed_name ?? '');
    line('Signed', `${new Date(s.signed_at).toISOString().replace('T', ' ').slice(0, 19)} UTC`);
    if (s.viewed_at) line('First opened', `${new Date(s.viewed_at).toISOString().replace('T', ' ').slice(0, 19)} UTC`);
    line('From address', s.ip ?? 'not recorded');
    line('Browser', s.user_agent || 'not recorded');
    y -= 6;
  }
  y -= 10;
  for (const part of wrap('Each person opened the document through a link sent to their email address, read it, typed their name and agreed that this is their signature. '
    + 'The SHA-256 above identifies the exact file signed: any change to the file gives another value. This is a simple electronic signature, not one made with a qualified certificate.', 8, W - 2 * M)) {
    doc.text(M, y, part, 8); y -= 11;
  }
  return doc.bytes();
}
