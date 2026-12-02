import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Db, type Tx } from '../core/db.ts';
import { authorize } from './authz.ts';
import { sha256 } from './crypto.ts';

/**
 * OAuth 2.0 for other applications (RFC 6749 with PKCE, RFC 7636, and token
 * revocation, RFC 7009). An administrator registers the application with its
 * redirect addresses and the most it may ask for. A person then signs in on the
 * BAATS approval page and agrees; the application gets an access token for one
 * hour and, with offline_access, a refresh token for 30 days that is replaced at
 * each use. The application acts as that person: their roles still decide every
 * call, and the scopes narrow it to the modules the person agreed to. Codes,
 * tokens and secrets are kept only as hashes.
 */

/** Modules an application can be given, by the first part of the API path (/v1/<module>/...). */
export const SCOPES: Record<string, string> = {
  profile: 'Your name, email and permissions',
  offline_access: 'Stay connected when you are not using it (a refresh token)',
  fin: 'Finance: accounts, invoices, payments, VAT and reports',
  sal: 'Sales orders, deliveries and invoicing',
  pur: 'Purchasing: requisitions, purchase orders and receipts',
  inv: 'Inventory: items in stock, moves and counts',
  crm: 'Customers, leads and opportunities',
  mdm: 'Customers, suppliers and items (master data)',
  hr: 'People and payroll',
  ess: 'Your own payslips, leave and claims',
  org: 'The organization chart and employees',
  prj: 'Projects and timesheets',
  con: 'Construction contracts, payment certificates and subcontracts',
  re: 'Properties, tenancy contracts, rent and cheques',
  pos: 'Point of sale: tills, shifts, sales and restaurant orders',
  hot: 'Hotels: reservations, the front desk, guest folios and the night audit',
  hc: 'Clinics: patients, appointments, visits, billing and insurance claims',
  sch: 'Schools: students, enrolment, attendance, term fees and collections',
  mfg: 'Manufacturing',
  mnt: 'Maintenance',
  flt: 'Fleet',
  bi: 'Dashboards, KPIs and reports',
  dms: 'Documents',
  lgl: 'Contracts',
  grc: 'Risk, controls, compliance and audit',
  svc: 'Service desk',
  qms: 'Quality',
  hse: 'Health and safety',
  fac: 'Facilities and bookings',
  wf: 'Approvals in your inbox',
};
/** Each module scope also comes as "<module>:read", which allows reading only. */
const scopeKnown = (s: string) => !!SCOPES[s] || (/^[a-z]+:read$/.test(s) && !!SCOPES[s.slice(0, -5)] && !['profile', 'offline_access'].includes(s.slice(0, -5)));

/**
 * Whether a call fits the scopes an application was given. Administration (users,
 * roles, integrations, the platform, keys and these apps) is never open to an app.
 */
export function scopeAllows(scopes: string[], method: string, url: string): boolean {
  const m = /^\/v1\/([a-z]+)(\/|$)/.exec(url);
  if (!m) return false;
  const read = ['GET', 'HEAD'].includes(method);
  if (m[1] === 'me') return url === '/v1/me' && read && scopes.includes('profile');
  if (m[1] === 'auth' && url === '/v1/auth/logout') return true;
  if (!SCOPES[m[1]] || ['profile', 'offline_access'].includes(m[1])) return false;
  return scopes.includes(m[1]) || (read && scopes.includes(`${m[1]}:read`));
}

/** Errors in the shape OAuth clients expect ({ error, error_description }). */
export class OAuthError extends Error {
  code: string; status: number;
  constructor(code: string, description: string, status = 400) { super(description); this.code = code; this.status = status; }
}

const ACCESS_SECONDS = 3600, REFRESH_DAYS = 30, CODE_MINUTES = 10;
const tenantOf = (s: string) => { const t = s.split('.')[0]; return /^[0-9a-f-]{36}$/.test(t) ? t : null; };
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** Where an application may send people back: https, this computer, or a phone app's own scheme (reverse domain, like com.example.app:/done). */
export function checkRedirectUri(raw: string): string {
  const s = raw.trim();
  let u: URL;
  try { u = new URL(s); } catch { throw new ValidationError(`${s} is not an address`); }
  if (u.hash) throw new ValidationError('a redirect address cannot have a #fragment');
  const local = u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  const native = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+:$/.test(u.protocol);
  if (u.protocol !== 'https:' && !local && !native) throw new ValidationError(`${s}: a redirect address is https, http://localhost, or an app scheme like com.example.app:/callback`);
  return s;
}

function checkScopes(list: string[]): string[] {
  const out = [...new Set(list.map((x) => x.trim()).filter(Boolean))];
  const bad = out.filter((x) => !scopeKnown(x));
  if (bad.length) throw new ValidationError(`unknown scope ${bad.join(', ')}: the scopes are ${Object.keys(SCOPES).join(', ')}, and <module>:read`);
  if (!out.length) throw new ValidationError('give at least one scope');
  return out;
}

// --- Applications -----------------------------------------------------------------------------

export async function createClient(tx: Tx, ctx: Ctx, input: { name: string; redirectUris: string[]; scopes: string[]; confidential: boolean }) {
  await authorize(tx, ctx, 'iam.oauth.manage');
  if (!input.name?.trim()) throw new ValidationError('give the application a name');
  if (!input.redirectUris?.length) throw new ValidationError('give at least one redirect address');
  const uris = input.redirectUris.map(checkRedirectUri);
  const scopes = checkScopes(input.scopes);
  const tenant = (await one(tx, 'SELECT app.tenant() AS t')).t as string;
  const clientId = `${tenant}.oc_${randomBytes(12).toString('base64url')}`;
  const secret = input.confidential ? `ocs_${randomBytes(30).toString('base64url')}` : null;
  const c = await one(tx, `INSERT INTO iam.oauth_clients (tenant_id, client_id, name, redirect_uris, scopes, confidential, secret_hash, created_by)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7) RETURNING id, client_id, name, redirect_uris, scopes, confidential, created_at`,
  [clientId, input.name.trim(), uris, scopes, input.confidential, secret ? sha256(secret) : null, ctx.userId]);
  return { ...c, client_secret: secret };
}

export async function listClients(tx: Tx, ctx: Ctx) {
  await authorize(tx, ctx, 'iam.oauth.manage');
  return many(tx, `SELECT c.id, c.client_id, c.name, c.redirect_uris, c.scopes, c.confidential, c.created_at, c.revoked_at,
      (SELECT count(DISTINCT t.user_id)::int FROM iam.oauth_tokens t WHERE t.client_id = c.id AND t.revoked_at IS NULL
          AND (t.access_expires_at > now() OR t.refresh_expires_at > now())) AS connected_users,
      (SELECT max(t.last_used_at) FROM iam.oauth_tokens t WHERE t.client_id = c.id) AS last_used_at
    FROM iam.oauth_clients c ORDER BY c.created_at DESC`);
}

/** Revoking an application ends every token it holds, at once. */
export async function revokeClient(tx: Tx, ctx: Ctx, id: string) {
  await authorize(tx, ctx, 'iam.oauth.manage');
  const c = await one(tx, 'SELECT revoked_at FROM iam.oauth_clients WHERE id = $1 FOR UPDATE', [id]);
  if (!c) throw new NotFoundError('application');
  if (c.revoked_at) throw new ConflictError('the application is already revoked');
  await tx.query('UPDATE iam.oauth_clients SET revoked_at = now() WHERE id = $1', [id]);
  const r = await tx.query('UPDATE iam.oauth_tokens SET revoked_at = now() WHERE client_id = $1 AND revoked_at IS NULL', [id]);
  return { revoked: true, tokens: r.rowCount };
}

/** The applications this person has let in, and taking one back. */
export async function myApps(tx: Tx, ctx: Ctx) {
  return many(tx, `SELECT c.id, c.name, array_agg(DISTINCT s) AS scopes, min(t.created_at) AS since, max(t.last_used_at) AS last_used_at
      FROM iam.oauth_tokens t JOIN iam.oauth_clients c ON c.id = t.client_id, unnest(t.scopes) s
     WHERE t.user_id = $1 AND t.revoked_at IS NULL AND (t.access_expires_at > now() OR t.refresh_expires_at > now())
     GROUP BY c.id, c.name ORDER BY c.name`, [ctx.userId]);
}
export async function disconnectApp(tx: Tx, ctx: Ctx, clientId: string) {
  const r = await tx.query('UPDATE iam.oauth_tokens SET revoked_at = now() WHERE client_id = $1 AND user_id = $2 AND revoked_at IS NULL', [clientId, ctx.userId]);
  if (!r.rowCount) throw new NotFoundError('connected application');
  return { disconnected: true };
}

// --- The approval page ------------------------------------------------------------------------

interface AuthorizeQuery { clientId: string; redirectUri: string; scope: string }

async function clientFor(tx: Tx, q: AuthorizeQuery) {
  const c = await one(tx, 'SELECT * FROM iam.oauth_clients WHERE client_id = $1', [q.clientId]);
  if (!c || c.revoked_at) throw new ValidationError('this application is not registered with BAATS, or was revoked');
  // Never send anyone to an address the application did not register (that would hand the code to someone else).
  if (!c.redirect_uris.includes(q.redirectUri)) throw new ValidationError('the redirect address is not one registered for this application');
  const asked = checkScopes(String(q.scope ?? '').split(' '));
  const extra = asked.filter((s) => !c.scopes.includes(s) && !(s.endsWith(':read') && c.scopes.includes(s.slice(0, -5))));
  if (extra.length) throw new ValidationError(`the application may not ask for ${extra.join(', ')}`);
  return { c, scopes: asked };
}

/** What the approval page shows before the person signs in. */
export async function clientInfo(db: Db, q: AuthorizeQuery) {
  const tenantId = tenantOf(q.clientId);
  if (!tenantId) throw new ValidationError('this application is not registered with BAATS');
  return db.withTenant({ tenantId, userId: null }, async (tx) => {
    const { c, scopes } = await clientFor(tx, q);
    const t = await one(tx, 'SELECT code, name FROM platform.tenants WHERE id = $1', [tenantId]);
    return { name: c.name, tenant: t?.code, organization: t?.name, redirectUri: q.redirectUri,
      scopes: scopes.map((s) => ({ scope: s, description: SCOPES[s] ?? `${SCOPES[s.slice(0, -5)]} (read only)` })) };
  });
}

/** The person agreed (signed in on the approval page): a code for the application, valid ten minutes, once. */
export async function approve(tx: Tx, ctx: Ctx, q: AuthorizeQuery & { state?: string; codeChallenge: string; codeChallengeMethod: string }) {
  if (ctx.scopes) throw new ForbiddenError('iam.oauth', {}, 'an application cannot approve another application');
  if (tenantOf(q.clientId) !== ctx.tenantId) throw new ValidationError('this application belongs to another organization');
  const { c, scopes } = await clientFor(tx, q);
  // PKCE is required of every application, with SHA-256 (the plain method protects nothing).
  if (q.codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.codeChallenge ?? '')) throw new ValidationError('the application must send a PKCE code_challenge with code_challenge_method=S256');
  const code = `${ctx.tenantId}.oa_${randomBytes(30).toString('base64url')}`;
  await tx.query(`INSERT INTO iam.oauth_codes (tenant_id, code_hash, client_id, user_id, redirect_uri, scopes, code_challenge, expires_at)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7))`,
  [sha256(code), c.id, ctx.userId, q.redirectUri, scopes, q.codeChallenge, CODE_MINUTES]);
  const back = new URL(q.redirectUri);
  back.searchParams.set('code', code);
  if (q.state) back.searchParams.set('state', q.state);
  return { redirect: back.toString() };
}

// --- The token endpoint -----------------------------------------------------------------------

export interface TokenRequest {
  grant_type?: string; code?: string; redirect_uri?: string; code_verifier?: string; refresh_token?: string;
  client_id?: string; client_secret?: string; scope?: string; token?: string;
}

/** The client's id and secret, from HTTP Basic or the form. */
export function clientCredentials(authorization: string | undefined, f: TokenRequest): { id: string; secret?: string } {
  if (authorization?.startsWith('Basic ')) {
    const [id, secret] = Buffer.from(authorization.slice(6), 'base64').toString('utf8').split(':').map((x) => decodeURIComponent(x ?? ''));
    return { id, secret };
  }
  return { id: String(f.client_id ?? ''), secret: f.client_secret };
}

async function authClient(tx: Tx, cred: { id: string; secret?: string }) {
  const c = await one(tx, 'SELECT * FROM iam.oauth_clients WHERE client_id = $1', [cred.id]);
  if (!c || c.revoked_at) throw new OAuthError('invalid_client', 'unknown or revoked application', 401);
  if (c.confidential && !(cred.secret && same(sha256(cred.secret), c.secret_hash))) throw new OAuthError('invalid_client', 'the client secret does not match', 401);
  return c;
}

async function issue(tx: Tx, clientId: string, userId: string, scopes: string[]) {
  const tenant = (await one(tx, 'SELECT app.tenant() AS t')).t as string;
  const access = `${tenant}.ot_${randomBytes(30).toString('base64url')}`;
  const refresh = scopes.includes('offline_access') ? `${tenant}.or_${randomBytes(30).toString('base64url')}` : null;
  const t = await one(tx, `INSERT INTO iam.oauth_tokens (tenant_id, client_id, user_id, scopes, access_hash, refresh_hash, access_expires_at, refresh_expires_at)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, now() + make_interval(secs => $6), CASE WHEN $5::text IS NULL THEN NULL ELSE now() + make_interval(days => $7) END) RETURNING id`,
  [clientId, userId, scopes, sha256(access), refresh ? sha256(refresh) : null, ACCESS_SECONDS, REFRESH_DAYS]);
  return { id: t.id, body: { access_token: access, token_type: 'Bearer', expires_in: ACCESS_SECONDS, scope: scopes.join(' '), ...(refresh ? { refresh_token: refresh } : {}) } };
}

export async function token(db: Db, authorization: string | undefined, f: TokenRequest) {
  const cred = clientCredentials(authorization, f);
  const tenantId = tenantOf(cred.id);
  if (!tenantId) throw new OAuthError('invalid_client', 'unknown application', 401);
  const outcome = await db.withTenant({ tenantId, userId: null }, async (tx) => {
    const c = await authClient(tx, cred);
    if (f.grant_type === 'authorization_code') {
      const row = await one(tx, `SELECT k.*, u.status AS user_status FROM iam.oauth_codes k JOIN iam.users u ON u.id = k.user_id WHERE k.code_hash = $1 FOR UPDATE OF k`, [sha256(String(f.code ?? ''))]);
      if (!row || row.client_id !== c.id) return { error: new OAuthError('invalid_grant', 'the code is not valid') };
      // A code used twice was stolen or replayed: the tokens it gave are ended too (RFC 6749, 4.1.2).
      if (row.used_at) {
        await tx.query('UPDATE iam.oauth_tokens SET revoked_at = now() WHERE client_id = $1 AND user_id = $2 AND revoked_at IS NULL', [c.id, row.user_id]);
        return { error: new OAuthError('invalid_grant', 'the code was already used') };
      }
      if (new Date(row.expires_at) < new Date()) return { error: new OAuthError('invalid_grant', 'the code has expired') };
      if (row.redirect_uri !== f.redirect_uri) return { error: new OAuthError('invalid_grant', 'redirect_uri differs from the one the code was given for') };
      const verifier = String(f.code_verifier ?? '');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !same(createHash('sha256').update(verifier).digest('base64url'), row.code_challenge)) {
        return { error: new OAuthError('invalid_grant', 'the PKCE code_verifier does not match') };
      }
      if (row.user_status !== 'active') return { error: new OAuthError('invalid_grant', 'the person is no longer active') };
      const t = await issue(tx, c.id, row.user_id, row.scopes);
      await tx.query('UPDATE iam.oauth_codes SET used_at = now(), token_id = $2 WHERE code_hash = $1', [row.code_hash, t.id]);
      return { body: t.body };
    }
    if (f.grant_type === 'refresh_token') {
      const old = await one(tx, `SELECT t.*, u.status AS user_status FROM iam.oauth_tokens t JOIN iam.users u ON u.id = t.user_id WHERE t.refresh_hash = $1 FOR UPDATE OF t`, [sha256(String(f.refresh_token ?? ''))]);
      if (!old || old.client_id !== c.id) return { error: new OAuthError('invalid_grant', 'the refresh token is not valid') };
      if (old.replaced_by) {
        // An old refresh token came back: someone else has a copy. End this person's tokens for the application.
        await tx.query('UPDATE iam.oauth_tokens SET revoked_at = now() WHERE client_id = $1 AND user_id = $2 AND revoked_at IS NULL', [c.id, old.user_id]);
        return { error: new OAuthError('invalid_grant', 'the refresh token was already used; the application must ask the person again') };
      }
      if (old.revoked_at || new Date(old.refresh_expires_at) < new Date() || old.user_status !== 'active') return { error: new OAuthError('invalid_grant', 'the refresh token has expired or was revoked') };
      let scopes: string[] = old.scopes;
      if (f.scope) {
        scopes = String(f.scope).split(' ').filter(Boolean);
        if (scopes.some((s) => !old.scopes.includes(s))) return { error: new OAuthError('invalid_scope', 'a refresh can narrow the scopes, not widen them') };
        if (!scopes.includes('offline_access')) scopes.push('offline_access');
      }
      const t = await issue(tx, c.id, old.user_id, scopes);
      await tx.query('UPDATE iam.oauth_tokens SET revoked_at = now(), replaced_by = $2 WHERE id = $1', [old.id, t.id]);
      return { body: t.body };
    }
    return { error: new OAuthError('unsupported_grant_type', 'grant_type is authorization_code or refresh_token (machine clients use an API key)') };
  });
  // The revocations above must be kept, so the error is thrown after the transaction.
  if (outcome.error) throw outcome.error;
  return outcome.body;
}

/** RFC 7009: the application gives a token back. The answer is the same whether or not it was known. */
export async function revoke(db: Db, authorization: string | undefined, f: TokenRequest) {
  const cred = clientCredentials(authorization, f);
  const tenantId = tenantOf(cred.id);
  if (!tenantId) throw new OAuthError('invalid_client', 'unknown application', 401);
  await db.withTenant({ tenantId, userId: null }, async (tx) => {
    const c = await authClient(tx, cred);
    const h = sha256(String(f.token ?? ''));
    await tx.query('UPDATE iam.oauth_tokens SET revoked_at = now() WHERE client_id = $1 AND (access_hash = $2 OR refresh_hash = $2) AND revoked_at IS NULL', [c.id, h]);
  });
  return {};
}

/** The person and scopes of an access token, or null when it is unknown, expired or revoked, or its person or application is not active. */
export async function accessTokenUser(tx: Tx, token: string): Promise<{ userId: string; scopes: string[] } | null> {
  const t = await one(tx, `SELECT t.id, t.user_id, t.scopes, t.last_used_at FROM iam.oauth_tokens t
      JOIN iam.users u ON u.id = t.user_id JOIN iam.oauth_clients c ON c.id = t.client_id
     WHERE t.access_hash = $1 AND t.revoked_at IS NULL AND t.access_expires_at > now() AND u.status = 'active' AND c.revoked_at IS NULL`, [sha256(token)]);
  if (!t) return null;
  if (!t.last_used_at || Date.now() - new Date(t.last_used_at).getTime() > 60_000) await tx.query('UPDATE iam.oauth_tokens SET last_used_at = now() WHERE id = $1', [t.id]);
  return { userId: t.user_id, scopes: t.scopes };
}
