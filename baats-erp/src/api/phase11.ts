import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx, Tx } from '../core/db.ts';
import * as con from '../con/service.ts';
import * as re from '../re/service.ts';

type Run = <T>(req: FastifyRequest, fn: (tx: Tx, ctx: Ctx) => Promise<T>) => Promise<T>;
type B = any; // bodies are validated by the route schemas
type P = { company: string; id: string };

const str = { type: 'string', minLength: 1 } as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
const num = { type: 'number' } as const;
const pct = { type: 'number', minimum: 0, maximum: 100 } as const;
const body = (required: string[], properties: Record<string, object>) =>
  ({ body: { type: 'object', required, properties, additionalProperties: false } });
const money = (req: string[] = ['date', 'bankAccount', 'amount']) => body(req, { date, bankAccount: str, amount: { type: 'number', exclusiveMinimum: 0 }, reference: { type: 'string', maxLength: 300 } });
const boqLine = { type: 'object', required: ['itemNo', 'description', 'unit', 'quantity', 'rate'], additionalProperties: false,
  properties: { itemNo: str, description: str, unit: str, quantity: { type: 'number', exclusiveMinimum: 0 }, rate: { type: 'number', exclusiveMinimum: 0 } } };
const unit = { type: 'object', required: ['code', 'unitType'], additionalProperties: false,
  properties: { code: str, unitType: str, areaSqm: num, bedrooms: { type: 'integer', minimum: 0 }, marketRent: { type: 'number', minimum: 0 } } };
const chequeProps = { chequeNo: str, bankName: str, dueDate: date, amount: { type: 'number', exclusiveMinimum: 0 }, seq: { type: 'integer', minimum: 1 } };
const cheque = { type: 'object', required: ['chequeNo', 'bankName', 'dueDate', 'amount'], additionalProperties: false, properties: chequeProps };

/** Industry extensions (v1): contracting and property leasing. */
export function registerPhase11(app: FastifyInstance, run: Run): void {
  // --- Contracting ---
  app.get<{ Params: P }>('/v1/con/companies/:company/contracts', async (req) => run(req, (tx, ctx) => con.listContracts(tx, ctx, req.params.company)));
  app.post<{ Params: P }>('/v1/con/companies/:company/contracts', {
    schema: body(['code', 'name', 'customerId', 'taxCode', 'startDate', 'boq'], { code: str, name: str, customerId: uuid, taxCode: str, retentionPct: pct,
      retentionCapPct: { type: ['number', 'null'], minimum: 0, maximum: 50 }, advancePct: pct, defectsMonths: { type: 'integer', minimum: 0, maximum: 60 },
      startDate: date, endDate: date, boq: { type: 'array', minItems: 1, maxItems: 500, items: boqLine } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => con.createContract(tx, ctx, { ...(req.body as B), companyId: req.params.company })); });
  app.get<{ Params: P }>('/v1/con/contracts/:id', async (req) => run(req, (tx, ctx) => con.getContract(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/con/contracts/:id/variations', { schema: body(['description', 'quantity', 'rate'], { description: str, quantity: { type: 'number', exclusiveMinimum: 0 },
    unit: { type: 'string' }, rate: num, clientRef: { type: 'string', maxLength: 100 } }) },
  async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => con.addVariation(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/con/variations/:id/decide', { schema: body(['approve'], { approve: { type: 'boolean' } }) },
    async (req) => run(req, (tx, ctx) => con.decideVariation(tx, ctx, req.params.id, (req.body as B).approve)));
  app.post<{ Params: P }>('/v1/con/contracts/:id/advance', { schema: money(['date', 'bankAccount']) },
    async (req) => run(req, (tx, ctx) => con.recordAdvance(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/con/contracts/:id/certificates', {
    schema: body(['date', 'periodTo', 'progress'], { date, periodTo: date, clientRef: { type: 'string', maxLength: 100 },
      progress: { type: 'array', maxItems: 500, items: { type: 'object', required: ['boqItemId'], additionalProperties: false,
        properties: { boqItemId: uuid, cumulativeQty: { type: 'number', minimum: 0 }, cumulativePct: pct } } } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => con.draftCertificate(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P }>('/v1/con/certificates/:id', async (req) => run(req, (tx, ctx) => con.getCertificate(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/con/certificates/:id/post', async (req) => run(req, (tx, ctx) => con.postCertificate(tx, ctx, req.params.id)));
  app.delete<{ Params: P }>('/v1/con/certificates/:id', async (req) => run(req, (tx, ctx) => con.deleteDraftCertificate(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/con/contracts/:id/complete', { schema: body(['date'], { date }) }, async (req) => run(req, (tx, ctx) => con.completeContract(tx, ctx, req.params.id, (req.body as B).date)));
  app.post<{ Params: P }>('/v1/con/contracts/:id/retention-receipts', { schema: money() }, async (req) => run(req, (tx, ctx) => con.receiveRetention(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/con/contracts/:id/subcontracts', {
    schema: body(['code', 'description', 'supplierId', 'value', 'taxCode'], { code: str, description: str, supplierId: uuid, value: { type: 'number', exclusiveMinimum: 0 },
      retentionPct: pct, taxCode: str, costAccount: str }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => con.createSubcontract(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P }>('/v1/con/subcontracts/:id/certificates', async (req) => run(req, (tx, ctx) => con.listSubCertificates(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/con/subcontracts/:id/certificates', { schema: body(['date', 'cumulativePct'], { date, cumulativePct: { type: 'number', exclusiveMinimum: 0, maximum: 100 },
    supplierRef: { type: 'string', maxLength: 100 } }) },
  async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => con.certifySubcontract(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/con/subcontracts/:id/retention-payments', { schema: money() }, async (req) => run(req, (tx, ctx) => con.paySubRetention(tx, ctx, req.params.id, req.body as B)));

  // --- Property leasing ---
  app.get<{ Params: P }>('/v1/re/companies/:company/properties', async (req) => run(req, (tx, ctx) => re.listProperties(tx, ctx, req.params.company)));
  app.post<{ Params: P }>('/v1/re/companies/:company/properties', {
    schema: body(['code', 'name'], { code: str, name: str, address: { type: 'string' }, city: { type: 'string' }, plotNo: { type: 'string' }, units: { type: 'array', maxItems: 500, items: unit } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => re.createProperty(tx, ctx, { ...(req.body as B), companyId: req.params.company })); });
  app.post<{ Params: P }>('/v1/re/properties/:id/units', { schema: { body: unit } }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => re.addUnit(tx, ctx, req.params.id, req.body as B)); });
  app.patch<{ Params: P }>('/v1/re/units/:id', { schema: body([], { marketRent: { type: 'number', minimum: 0 }, active: { type: 'boolean' } }) },
    async (req) => run(req, (tx, ctx) => re.updateUnit(tx, ctx, req.params.id, req.body as B)));
  app.get<{ Params: P }>('/v1/re/companies/:company/leases', async (req) => run(req, (tx, ctx) => re.listLeases(tx, ctx, req.params.company, { status: (req.query as B).status })));
  app.post<{ Params: P }>('/v1/re/companies/:company/leases', {
    schema: body(['unitId', 'customerId', 'startDate', 'endDate', 'annualRent', 'installments', 'taxCode'], { unitId: uuid, customerId: uuid, startDate: date, endDate: date,
      annualRent: { type: 'number', exclusiveMinimum: 0 }, installments: { type: 'integer' }, taxCode: str, deposit: { type: 'number', minimum: 0 },
      registrationNo: { type: 'string', maxLength: 100 }, notes: { type: 'string', maxLength: 2000 } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => re.createLease(tx, ctx, { ...(req.body as B), companyId: req.params.company })); });
  app.get<{ Params: P }>('/v1/re/leases/:id', async (req) => run(req, (tx, ctx) => re.getLease(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/re/leases/:id/activate', { schema: body([], { registrationNo: { type: 'string', maxLength: 100 } }) },
    async (req) => run(req, (tx, ctx) => re.activateLease(tx, ctx, req.params.id, (req.body ?? {}) as B)));
  app.post<{ Params: P }>('/v1/re/leases/:id/renew', { schema: body(['annualRent'], { annualRent: { type: 'number', exclusiveMinimum: 0 }, installments: { type: 'integer' }, endDate: date,
    taxCode: str, deposit: { type: 'number', minimum: 0 } }) },
  async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => re.renewLease(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/re/leases/:id/terminate', { schema: body(['date', 'reason'], { date, reason: str }) }, async (req) => run(req, (tx, ctx) => re.terminateLease(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/re/leases/:id/end', { schema: body(['date'], { date }) }, async (req) => run(req, (tx, ctx) => re.endLease(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/re/leases/:id/cheques', { schema: body(['date', 'cheques'], { date, cheques: { type: 'array', minItems: 1, maxItems: 24, items: cheque } }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => re.receiveCheques(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/re/leases/:id/deposit', { schema: money() }, async (req) => run(req, (tx, ctx) => re.receiveDeposit(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/re/leases/:id/deposit-refund', { schema: body(['date', 'bankAccount', 'refund'], { date, bankAccount: str, refund: { type: 'number', minimum: 0 },
    keep: { type: 'number', minimum: 0 }, reason: { type: 'string', maxLength: 500 } }) },
  async (req) => run(req, (tx, ctx) => re.refundDeposit(tx, ctx, req.params.id, req.body as B)));
  app.get<{ Params: P }>('/v1/re/companies/:company/cheques', async (req) => run(req, (tx, ctx) => re.listCheques(tx, ctx, req.params.company, { status: (req.query as B).status, dueBy: (req.query as B).dueBy })));
  app.post<{ Params: P }>('/v1/re/cheques/:id/deposit', { schema: body(['date', 'bankAccount'], { date, bankAccount: str }) }, async (req) => run(req, (tx, ctx) => re.depositCheque(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/re/cheques/:id/bounce', { schema: body(['date', 'reason'], { date, reason: str, charge: { type: 'number', minimum: 0 } }) },
    async (req) => run(req, (tx, ctx) => re.bounceCheque(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/re/cheques/:id/return', { schema: body(['date', 'reason'], { date, reason: str }) }, async (req) => run(req, (tx, ctx) => re.returnCheque(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/re/cheques/:id/replace', { schema: body(['date', 'chequeNo', 'bankName', 'dueDate', 'amount'], { date, ...chequeProps }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => re.replaceCheque(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/re/companies/:company/invoice-rent', { schema: body(['upTo'], { upTo: date }) }, async (req) => run(req, (tx, ctx) => re.invoiceDueRent(tx, ctx, req.params.company, req.body as B)));
  app.post<{ Params: P }>('/v1/re/companies/:company/earn-rent', { schema: body(['month'], { month: { type: 'string', pattern: '^\\d{4}-\\d{2}$' } }) },
    async (req) => run(req, (tx, ctx) => re.recogniseRent(tx, ctx, req.params.company, req.body as B)));
  app.get<{ Params: P }>('/v1/re/companies/:company/rent-roll', async (req) => run(req, (tx, ctx) => re.rentRoll(tx, ctx, req.params.company, { date: String((req.query as B).date ?? new Date().toISOString().slice(0, 10)) })));
}
