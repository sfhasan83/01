import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx, Tx } from '../core/db.ts';
import * as pos from '../pos/service.ts';

type Run = <T>(req: FastifyRequest, fn: (tx: Tx, ctx: Ctx) => Promise<T>) => Promise<T>;
type B = any; // bodies are validated by the route schemas
type P = { company: string; id: string };

const str = { type: 'string', minLength: 1 } as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
const amount = { type: 'number', minimum: 0 } as const;
const qty = { type: 'number', exclusiveMinimum: 0 } as const;
const body = (required: string[], properties: Record<string, object>) =>
  ({ body: { type: 'object', required, properties, additionalProperties: false } });
const saleLine = { type: 'object', required: ['productId', 'qty'], additionalProperties: false, properties: { productId: uuid, qty, discount: amount } };

/** Point of sale (v1): registers, products, shifts and cash-up, sales and refunds, restaurant orders. */
export function registerPhase12(app: FastifyInstance, run: Run): void {
  // --- Set-up ---
  app.get<{ Params: P }>('/v1/pos/companies/:company/registers', async (req) => run(req, (tx, ctx) => pos.listRegisters(tx, ctx, req.params.company)));
  app.post<{ Params: P }>('/v1/pos/companies/:company/registers', {
    schema: body(['code', 'name', 'kind', 'warehouseId', 'customerId'], { code: str, name: str, kind: { enum: ['retail', 'restaurant'] }, warehouseId: uuid, customerId: uuid,
      cashAccount: str, cardAccount: str, serviceChargePct: { type: 'number', minimum: 0, maximum: 30 }, serviceTaxCode: str }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => pos.createRegister(tx, ctx, { ...(req.body as B), companyId: req.params.company })); });
  app.get<{ Params: P; Querystring: { register?: string } }>('/v1/pos/companies/:company/products',
    async (req) => run(req, (tx, ctx) => pos.listProducts(tx, ctx, req.params.company, { registerId: req.query.register || undefined })));
  app.post<{ Params: P }>('/v1/pos/companies/:company/products', {
    schema: body(['itemId', 'kind', 'price', 'taxCode'], { itemId: uuid, kind: { enum: ['goods', 'menu'] }, category: { type: 'string', maxLength: 60 }, price: amount, taxCode: str,
      active: { type: 'boolean' }, recipe: { type: 'array', maxItems: 50, items: { type: 'object', required: ['ingredientId', 'qty'], additionalProperties: false, properties: { ingredientId: uuid, qty } } } }),
  }, async (req) => run(req, (tx, ctx) => pos.saveProduct(tx, ctx, req.params.company, req.body as B)));
  app.post<{ Params: P }>('/v1/pos/registers/:id/tables', { schema: body(['code'], { code: str, area: { type: 'string', maxLength: 60 }, seats: { type: 'integer', minimum: 1, maximum: 100 } }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => pos.addTable(tx, ctx, req.params.id, req.body as B)); });

  // --- Shifts and sales ---
  app.get<{ Params: P }>('/v1/pos/registers/:id/shifts', async (req) => run(req, (tx, ctx) => pos.listShifts(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/pos/registers/:id/shifts', { schema: body(['openingFloat'], { openingFloat: amount, date }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => pos.openShift(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P }>('/v1/pos/shifts/:id/report', async (req) => run(req, (tx, ctx) => pos.shiftReport(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/pos/shifts/:id/close', { schema: body(['countedCash'], { countedCash: amount }) },
    async (req) => run(req, (tx, ctx) => pos.closeShift(tx, ctx, req.params.id, req.body as B)));
  app.get<{ Params: P }>('/v1/pos/shifts/:id/sales', async (req) => run(req, (tx, ctx) => pos.listSales(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/pos/shifts/:id/sales', {
    schema: body(['lines'], { customerId: uuid, reservationId: uuid, cash: amount, card: amount, lines: { type: 'array', minItems: 1, maxItems: 200, items: saleLine } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => pos.sell(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P }>('/v1/pos/sales/:id', async (req) => run(req, (tx, ctx) => pos.receipt(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/pos/sales/:id/refunds', {
    schema: body(['lines', 'method', 'reason'], { method: { enum: ['cash', 'card'] }, reason: str,
      lines: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', required: ['saleLineId', 'qty'], additionalProperties: false, properties: { saleLineId: uuid, qty } } } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => pos.refund(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P; Querystring: { from: string; to: string } }>('/v1/pos/companies/:company/summary', {
    schema: { querystring: { type: 'object', required: ['from', 'to'], properties: { from: date, to: date } } },
  }, async (req) => run(req, (tx, ctx) => pos.salesSummary(tx, ctx, req.params.company, req.query)));

  // --- Restaurant ---
  app.get<{ Params: P }>('/v1/pos/registers/:id/floor', async (req) => run(req, (tx, ctx) => pos.floor(tx, ctx, req.params.id)));
  app.get<{ Params: P }>('/v1/pos/registers/:id/kitchen', async (req) => run(req, (tx, ctx) => pos.kitchenQueue(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/pos/registers/:id/orders', { schema: body([], { tableId: uuid, covers: { type: 'integer', minimum: 1, maximum: 100 } }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => pos.openOrder(tx, ctx, req.params.id, req.body as B ?? {})); });
  app.get<{ Params: P }>('/v1/pos/orders/:id', async (req) => run(req, (tx, ctx) => pos.getOrder(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/pos/orders/:id/lines', {
    schema: body(['lines'], { lines: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', required: ['productId', 'qty'], additionalProperties: false,
      properties: { productId: uuid, qty, note: { type: 'string', maxLength: 200 } } } } }),
  }, async (req) => run(req, (tx, ctx) => pos.addToOrder(tx, ctx, req.params.id, (req.body as B).lines)));
  app.post<{ Params: P }>('/v1/pos/orders/:id/send', async (req) => run(req, (tx, ctx) => pos.sendToKitchen(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/pos/orders/:id/move', { schema: body(['tableId'], { tableId: uuid }) }, async (req) => run(req, (tx, ctx) => pos.moveOrder(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/pos/orders/:id/settle', { schema: body([], { cash: amount, card: amount, customerId: uuid, reservationId: uuid, serviceCharge: { type: 'boolean' } }) },
    async (req) => run(req, (tx, ctx) => pos.settleOrder(tx, ctx, req.params.id, req.body as B ?? {})));
  app.post<{ Params: P }>('/v1/pos/orders/:id/cancel', async (req) => run(req, (tx, ctx) => pos.cancelOrder(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/pos/order-lines/:id/ready', async (req) => run(req, (tx, ctx) => pos.markReady(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/pos/order-lines/:id/void', { schema: body([], { reason: { type: 'string', maxLength: 300 } }) },
    async (req) => run(req, (tx, ctx) => pos.voidLine(tx, ctx, req.params.id, req.body as B ?? {})));
}
