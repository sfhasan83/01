import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx, Tx } from '../core/db.ts';
import * as filing from '../fin/filing.ts';

type Run = <T>(req: FastifyRequest, fn: (tx: Tx, ctx: Ctx) => Promise<T>) => Promise<T>;
type B = any; // bodies are validated by the route schemas
type P = { company: string; id: string; periodKey: string };

const str = { type: 'string', minLength: 1, maxLength: 4000 } as const;
const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
const body = (required: string[], properties: Record<string, object>) =>
  ({ body: { type: 'object', required, properties, additionalProperties: false } });

/**
 * The user's device, for HMRC's fraud prevention headers: the address and port
 * from the connection, the rest from X-Client-* headers the console sends.
 */
function client(req: FastifyRequest): filing.ClientInfo {
  const h = (k: string) => { const v = req.headers[k]; return typeof v === 'string' && v.length <= 300 ? v : undefined; };
  return { ip: req.ip, port: req.socket.remotePort, deviceId: h('x-client-device-id'), timezone: h('x-client-timezone'), screens: h('x-client-screens'),
    windowSize: h('x-client-window-size'), userAgent: h('user-agent'), doNotTrack: h('dnt') === '1' };
}

/** Tax authority filing (v1): HMRC MTD VAT, FBR digital invoicing, IRP e-invoice registration. */
export function registerPhase17(app: FastifyInstance, run: Run, opts: filing.FilingOptions): void {
  app.get<{ Params: P }>('/v1/fin/companies/:company/tax-connections', async (req) => run(req, (tx, ctx) => filing.listConnections(tx, ctx, req.params.company)));
  app.post<{ Params: P }>('/v1/fin/companies/:company/tax-connections', {
    schema: body(['authority', 'environment', 'identifier'], { authority: { enum: ['hmrc', 'fbr', 'irp'] }, environment: { enum: ['sandbox', 'production', 'standin'] },
      identifier: { type: 'string', minLength: 1, maxLength: 20 }, clientId: str, clientSecret: str, username: str, password: str, token: str, publicKey: str, baseUrl: str }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => filing.createConnection(tx, ctx, opts, req.params.company, req.body as B)); });
  app.post<{ Params: P }>('/v1/fin/tax-connections/:id/retire', async (req) => run(req, (tx, ctx) => filing.retireConnection(tx, ctx, req.params.id)));
  app.get<{ Params: P }>('/v1/fin/companies/:company/tax-submissions', async (req) => run(req, (tx, ctx) => filing.listSubmissions(tx, ctx, req.params.company)));

  app.post<{ Params: P }>('/v1/fin/tax-connections/:id/test', async (req) => run(req, (tx, ctx) => filing.testConnection(tx, ctx, opts, req.params.id, client(req))));
  app.post<{ Params: P }>('/v1/fin/companies/:company/hmrc/test-business', {
    schema: body(['environment'], { environment: { enum: ['sandbox', 'standin'] }, clientId: str, clientSecret: str }),
  }, async (req) => run(req, (tx, ctx) => filing.hmrcCreateTestBusiness(tx, ctx, opts, req.params.company, req.body as B)));

  // --- HMRC sign-in ---
  app.post<{ Params: P }>('/v1/fin/tax-connections/:id/hmrc/authorize', { schema: body(['redirectUri'], { redirectUri: { type: 'string', minLength: 8, maxLength: 500 } }) },
    async (req) => run(req, (tx, ctx) => filing.authorizeHmrc(tx, ctx, opts, req.params.id, (req.body as B).redirectUri)));
  app.post<{ Params: P }>('/v1/fin/tax-connections/:id/hmrc/finish', {
    schema: body(['code', 'state', 'redirectUri'], { code: str, state: str, redirectUri: { type: 'string', minLength: 8, maxLength: 500 } }),
  }, async (req) => run(req, (tx, ctx) => filing.finishHmrc(tx, ctx, opts, req.params.id, req.body as B)));

  // --- MTD VAT ---
  app.get<{ Params: P }>('/v1/fin/companies/:company/mtd/obligations', async (req) => {
    const q = req.query as Record<string, string>;
    return run(req, (tx, ctx) => filing.hmrcObligations(tx, ctx, opts, req.params.company, client(req),
      { from: q.from, to: q.to, status: q.status === 'O' || q.status === 'F' ? q.status : undefined }));
  });
  app.get<{ Params: P }>('/v1/fin/companies/:company/mtd/returns/:periodKey/preview', async (req) =>
    run(req, (tx, ctx) => filing.hmrcPreview(tx, ctx, opts, req.params.company, client(req), req.params.periodKey)));
  app.post<{ Params: P }>('/v1/fin/companies/:company/mtd/returns', {
    schema: body(['periodKey', 'declaration'], { periodKey: { type: 'string', pattern: '^[A-Z0-9#]{4}$' }, declaration: { type: 'boolean' } }),
  }, async (req, reply) => {
    const r = await run(req, (tx, ctx) => filing.hmrcSubmit(tx, ctx, opts, req.params.company, client(req), req.body as B));
    reply.status(r.status === 'accepted' ? 201 : 200);
    return r;
  });
  app.get<{ Params: P }>('/v1/fin/companies/:company/mtd/returns/:periodKey', async (req) =>
    run(req, (tx, ctx) => filing.hmrcViewReturn(tx, ctx, opts, req.params.company, client(req), req.params.periodKey)));
  app.get<{ Params: P }>('/v1/fin/companies/:company/mtd/account', { schema: { querystring: { type: 'object', required: ['from', 'to'], properties: { from: date, to: date } } } },
    async (req) => { const q = req.query as B; return run(req, (tx, ctx) => filing.hmrcAccount(tx, ctx, opts, req.params.company, client(req), q.from, q.to)); });

  // --- FBR and IRP e-invoices ---
  app.post<{ Params: P }>('/v1/fin/einvoices/:id/send', async (req) => run(req, (tx, ctx) => filing.sendEinvoice(tx, ctx, opts, req.params.id)));
  app.post<{ Params: P }>('/v1/fin/companies/:company/einvoices/send-pending', async (req) => run(req, (tx, ctx) => filing.sendPendingEinvoices(tx, ctx, opts, req.params.company)));
}
