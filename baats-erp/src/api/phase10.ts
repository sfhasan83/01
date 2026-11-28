import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Ctx, Db, Tx } from '../core/db.ts';
import * as oauth from '../iam/oauth.ts';
import * as esign from '../corp/esign.ts';
import * as shop from '../sal/shop.ts';
import { baseUrl, type ConnectorOptions } from './phase8.ts';

type Run = <T>(req: FastifyRequest, fn: (tx: Tx, ctx: Ctx) => Promise<T>) => Promise<T>;
type B = any; // bodies are validated by the route schemas
type P = { company: string; id: string };

const str = { type: 'string', minLength: 1 } as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
const strs = { type: 'array', items: str, maxItems: 20 } as const;
const body = (required: string[], properties: Record<string, object>) =>
  ({ body: { type: 'object', required, properties, additionalProperties: false } });

/** The pages and calls reached without a session: signing, app approval, the OAuth endpoints and the stores' webhooks. */
export const CONNECT_PUBLIC_PATHS = ['/sign', '/sign/', '/oauth/authorize', '/connect/style.css', '/.well-known/oauth-authorization-server',
  '/v1/sign/view', '/v1/sign/file', '/v1/sign/sign', '/v1/sign/decline', '/v1/oauth/client', '/v1/oauth/token', '/v1/oauth/revoke',
  '/v1/shop/:tenant/:connection/orders'];

const PAGE_CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'";

/** E-signature, OAuth for other applications, and online store orders (v1). */
export function registerPhase10(app: FastifyInstance, run: Run, db: Db, opts: ConnectorOptions): void {
  const page = (file: string, type = 'text/html; charset=utf-8') => {
    const content = readFileSync(new URL(`../connect/${file}`, import.meta.url));
    return async (_req: FastifyRequest, reply: FastifyReply) => reply.header('content-type', type).header('cache-control', 'no-cache')
      .header('content-security-policy', PAGE_CSP).send(content);
  };
  app.get('/sign', async (_req, reply) => reply.redirect('/sign/'));
  app.get('/sign/', page('sign.html'));
  app.get('/oauth/authorize', page('authorize.html'));
  app.get('/connect/style.css', page('style.css', 'text/css; charset=utf-8'));

  // --- E-signature ---
  app.post<{ Params: P }>('/v1/dms/documents/:id/signature-requests', {
    schema: body(['signers'], { title: { type: 'string', maxLength: 200 }, message: { type: 'string', maxLength: 2000 }, expiresInDays: { type: 'integer' },
      signers: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'object', required: ['name', 'email'], additionalProperties: false, properties: { name: str, email: str } } } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => esign.sendForSignature(tx, ctx, req.params.id, { ...(req.body as B), signBase: baseUrl(req, opts) })); });
  app.get('/v1/dms/signature-requests', async (req) => run(req, (tx, ctx) => esign.listRequests(tx, ctx, { documentId: (req.query as B).documentId, status: (req.query as B).status })));
  app.get<{ Params: P }>('/v1/dms/signature-requests/:id', async (req) => run(req, (tx, ctx) => esign.getRequest(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/dms/signature-requests/:id/resend', async (req) => run(req, (tx, ctx) => esign.resendLink(tx, ctx, req.params.id, baseUrl(req, opts))));
  app.post<{ Params: P }>('/v1/dms/signature-requests/:id/cancel', async (req) => run(req, (tx, ctx) => esign.cancelRequest(tx, ctx, req.params.id)));
  const tokenBody = (extra: Record<string, object> = {}, required: string[] = []) => body(['token', ...required], { token: { type: 'string', minLength: 40, maxLength: 200 }, ...extra });
  app.post('/v1/sign/view', { schema: tokenBody() }, async (req) => esign.signerView(db, (req.body as B).token));
  app.post('/v1/sign/file', { schema: tokenBody() }, async (req, reply) => {
    const f = await esign.signerFile(db, (req.body as B).token);
    return reply.header('content-type', f.content_type).header('content-disposition', `attachment; filename="${f.file_name.replace(/["\\\r\n]/g, '_')}"`)
      .header('x-content-sha256', f.sha256).send(f.content);
  });
  app.post('/v1/sign/sign', { schema: tokenBody({ typedName: { type: 'string', maxLength: 200 }, agree: { type: 'boolean' } }, ['typedName', 'agree']) },
    async (req) => esign.sign(db, (req.body as B).token, { typedName: (req.body as B).typedName, agree: (req.body as B).agree, ip: req.ip,
      userAgent: String(req.headers['user-agent'] ?? ''), signBase: baseUrl(req, opts) }));
  app.post('/v1/sign/decline', { schema: tokenBody({ reason: { type: 'string', maxLength: 1000 } }, ['reason']) },
    async (req) => esign.decline(db, (req.body as B).token, { reason: (req.body as B).reason, ip: req.ip }));

  // --- OAuth for other applications ---
  app.get('/v1/iam/oauth-clients', async (req) => run(req, (tx, ctx) => oauth.listClients(tx, ctx)));
  app.post('/v1/iam/oauth-clients', { schema: body(['name', 'redirectUris', 'scopes', 'confidential'], { name: str, redirectUris: strs, scopes: { type: 'array', items: str, maxItems: 60 }, confidential: { type: 'boolean' } }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => oauth.createClient(tx, ctx, req.body as B)); });
  app.post<{ Params: P }>('/v1/iam/oauth-clients/:id/revoke', async (req) => run(req, (tx, ctx) => oauth.revokeClient(tx, ctx, req.params.id)));
  app.get('/v1/iam/oauth-scopes', async () => oauth.SCOPES);
  app.get('/v1/me/apps', async (req) => run(req, (tx, ctx) => oauth.myApps(tx, ctx)));
  app.delete<{ Params: P }>('/v1/me/apps/:id', async (req) => run(req, (tx, ctx) => oauth.disconnectApp(tx, ctx, req.params.id)));
  app.get('/v1/oauth/client', async (req) => {
    const q = req.query as B;
    return oauth.clientInfo(db, { clientId: String(q.client_id ?? ''), redirectUri: String(q.redirect_uri ?? ''), scope: String(q.scope ?? '') });
  });
  app.post('/v1/oauth/approve', { schema: body(['clientId', 'redirectUri', 'scope', 'codeChallenge', 'codeChallengeMethod'], {
    clientId: str, redirectUri: str, scope: str, state: { type: 'string', maxLength: 500 }, codeChallenge: str, codeChallengeMethod: str }) },
  async (req) => run(req, (tx, ctx) => oauth.approve(tx, ctx, req.body as B)));
  app.get('/.well-known/oauth-authorization-server', async (req) => {
    const base = baseUrl(req, opts);
    return { issuer: base, authorization_endpoint: `${base}/oauth/authorize`, token_endpoint: `${base}/v1/oauth/token`, revocation_endpoint: `${base}/v1/oauth/revoke`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
      scopes_supported: [...Object.keys(oauth.SCOPES), ...Object.keys(oauth.SCOPES).filter((s) => !['profile', 'offline_access'].includes(s)).map((s) => `${s}:read`)] };
  });
  // The token endpoint takes the form encoding OAuth clients send (and JSON); errors come in OAuth's own shape.
  app.register(async (form) => {
    form.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16_384 }, (_req, b, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(b))));
    });
    const answer = async (reply: FastifyReply, fn: () => Promise<unknown>) => {
      reply.header('cache-control', 'no-store').header('pragma', 'no-cache');
      try { return await fn(); } catch (err) {
        if (err instanceof oauth.OAuthError) {
          if (err.status === 401) reply.header('www-authenticate', 'Basic realm="BAATS"');
          return reply.status(err.status).send({ error: err.code, error_description: err.message });
        }
        throw err;
      }
    };
    form.post('/v1/oauth/token', async (req, reply) => answer(reply, () => oauth.token(db, req.headers.authorization, (req.body ?? {}) as B)));
    form.post('/v1/oauth/revoke', async (req, reply) => answer(reply, () => oauth.revoke(db, req.headers.authorization, (req.body ?? {}) as B)));
  });

  // --- Online stores ---
  app.get<{ Params: P }>('/v1/sal/companies/:company/shops', async (req) => run(req, (tx, ctx) => shop.listConnections(tx, ctx, req.params.company)));
  app.post<{ Params: P }>('/v1/sal/companies/:company/shops', {
    schema: body(['platform', 'name', 'shopUrl', 'customer', 'taxCode', 'secret'], { platform: { enum: ['shopify', 'woocommerce'] }, name: str, shopUrl: str, customer: str,
      warehouseId: uuid, taxCode: str, shippingAccount: str, secret: str, clearingAccount: str }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => shop.createConnection(tx, ctx, opts.secretKey, { ...(req.body as B), companyId: req.params.company })); });
  app.patch<{ Params: P }>('/v1/sal/shops/:id', { schema: body([], { active: { type: 'boolean' }, secret: str, warehouseId: { type: ['string', 'null'] }, taxCode: str, shippingAccount: { type: ['string', 'null'] } }) },
    async (req) => run(req, (tx, ctx) => shop.updateConnection(tx, ctx, opts.secretKey, req.params.id, req.body as B)));
  app.get<{ Params: P }>('/v1/sal/companies/:company/shop-orders', async (req) =>
    run(req, (tx, ctx) => shop.listOrders(tx, ctx, req.params.company, { status: (req.query as B).status, connectionId: (req.query as B).connectionId })));
  app.post<{ Params: P }>('/v1/sal/shop-orders/:id/retry', async (req) => run(req, (tx, ctx) => shop.retryOrder(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/sal/shop-orders/:id/fulfil', { schema: body(['date'], { date }) }, async (req) => run(req, (tx, ctx) => shop.fulfilOrder(tx, ctx, req.params.id, req.body as B)));
  // The stores sign the body exactly as sent.
  app.register(async (raw) => {
    raw.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 1_048_576 }, (_req, b, done) => done(null, b));
    raw.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16_384 }, (_req, b, done) => done(null, b));
    raw.post<{ Params: { tenant: string; connection: string } }>('/v1/shop/:tenant/:connection/orders', async (req, reply) =>
      reply.status(200).send(await shop.receive(db, opts.secretKey, req.params.tenant, req.params.connection, req.headers as Record<string, string>, String(req.body ?? ''))));
  });
}
