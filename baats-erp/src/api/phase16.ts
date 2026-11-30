import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx, Tx } from '../core/db.ts';
import * as zd from '../fin/zatca_device.ts';
import * as wps from '../hr/wps_gcc.ts';

type Run = <T>(req: FastifyRequest, fn: (tx: Tx, ctx: Ctx) => Promise<T>) => Promise<T>;
type B = any; // bodies are validated by the route schemas
type P = { company: string; id: string };

const str = { type: 'string', minLength: 1 } as const;
const body = (required: string[], properties: Record<string, object>) =>
  ({ body: { type: 'object', required, properties, additionalProperties: false } });

/** Gulf compliance (v1): ZATCA onboarding, clearance and reporting; GCC wage protection files. */
export function registerPhase16(app: FastifyInstance, run: Run, zatca: zd.ZatcaOptions): void {
  // --- ZATCA e-invoicing units ---
  app.get<{ Params: P }>('/v1/fin/companies/:company/zatca/devices', async (req) => run(req, (tx, ctx) => zd.listDevices(tx, ctx, req.params.company)));
  app.post<{ Params: P }>('/v1/fin/companies/:company/zatca/devices', {
    schema: body(['name', 'environment', 'industry'], { name: { type: 'string', minLength: 1, maxLength: 64 }, environment: { enum: ['sandbox', 'simulation', 'production', 'standin'] },
      branch: { type: 'string', minLength: 1, maxLength: 64 }, industry: { type: 'string', minLength: 1, maxLength: 64 } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => zd.createDevice(tx, ctx, zatca, req.params.company, req.body as B)); });
  app.post<{ Params: P }>('/v1/fin/zatca/devices/:id/compliance', { schema: body(['otp'], { otp: { type: 'string', pattern: '^\\d{6}$' } }) },
    async (req) => run(req, (tx, ctx) => zd.requestCompliance(tx, ctx, zatca, req.params.id, (req.body as B).otp)));
  app.post<{ Params: P }>('/v1/fin/zatca/devices/:id/checks', async (req) => run(req, (tx, ctx) => zd.runComplianceChecks(tx, ctx, zatca, req.params.id)));
  app.post<{ Params: P }>('/v1/fin/zatca/devices/:id/production', async (req) => run(req, (tx, ctx) => zd.requestProduction(tx, ctx, zatca, req.params.id)));
  app.post<{ Params: P }>('/v1/fin/zatca/devices/:id/retire', async (req) => run(req, (tx, ctx) => zd.retireDevice(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/fin/einvoices/:id/submit', async (req) => run(req, (tx, ctx) => zd.submit(tx, ctx, zatca, req.params.id)));
  app.post<{ Params: P }>('/v1/fin/companies/:company/zatca/submit-pending', async (req) => run(req, (tx, ctx) => zd.submitPending(tx, ctx, zatca, req.params.company)));
  app.get<{ Params: P }>('/v1/fin/einvoices/:id/cleared-xml', async (req, reply) => {
    const x = await run(req, (tx, ctx) => zd.clearedXml(tx, ctx, req.params.id));
    reply.header('content-type', 'application/xml; charset=utf-8');
    return x;
  });

  // --- Wage protection outside the UAE ---
  app.patch<{ Params: P }>('/v1/hr/contracts/:id/wps', {
    schema: body([], { idType: { enum: ['civil_id', 'passport', 'qid', 'cpr'] }, idNumber: str, visaId: { type: ['string', 'null'], maxLength: 30 }, bankCode: str, iban: str }),
  }, async (req) => run(req, (tx, ctx) => wps.setWpsDetails(tx, ctx, req.params.id, req.body as B)));
  app.get<{ Params: P }>('/v1/hr/payroll/:id/payment-file', async (req, reply) => {
    const f = await run(req, (tx, ctx) => wps.paymentFile(tx, ctx, req.params.id));
    reply.header('content-type', f.content.startsWith('<?xml') ? 'application/xml; charset=utf-8' : 'text/csv; charset=utf-8');
    return f.content;
  });
}
