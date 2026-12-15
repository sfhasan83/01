import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx, Tx } from '../core/db.ts';
import * as hot from '../hot/service.ts';

type Run = <T>(req: FastifyRequest, fn: (tx: Tx, ctx: Ctx) => Promise<T>) => Promise<T>;
type B = any; // bodies are validated by the route schemas
type P = { company: string; id: string };

const str = { type: 'string', minLength: 1 } as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
const amount = { type: 'number', minimum: 0 } as const;
const pct = { type: 'number', minimum: 0, maximum: 25 } as const;
const method = { enum: ['cash', 'card', 'bank'] } as const;
const body = (required: string[], properties: Record<string, object>) =>
  ({ body: { type: 'object', required, properties, additionalProperties: false } });
const pay = { cash: amount, card: amount, bank: amount, bankAccount: str, refundTo: method };

/** Hotels (v1): set-up, reservations, the front desk, folios, the night audit and reports. */
export function registerPhase13(app: FastifyInstance, run: Run): void {
  // --- Set-up ---
  app.get<{ Params: P }>('/v1/hot/companies/:company/hotels', async (req) => run(req, (tx, ctx) => hot.listHotels(tx, ctx, req.params.company)));
  app.post<{ Params: P }>('/v1/hot/companies/:company/hotels', {
    schema: body(['code', 'name', 'guestPartyId', 'taxCode', 'businessDate'], { code: str, name: str, guestPartyId: uuid, taxCode: str, serviceChargePct: pct, cityFeePct: pct,
      cityFeeTaxCode: str, tourismFee: amount, tourismFeeTaxCode: str, cashAccount: str, cardAccount: str, businessDate: date }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hot.createHotel(tx, ctx, { ...(req.body as B), companyId: req.params.company })); });
  app.get<{ Params: P }>('/v1/hot/companies/:company/in-house', async (req) => run(req, (tx, ctx) => hot.inHouseGuests(tx, ctx, req.params.company)));
  app.get<{ Params: P }>('/v1/hot/hotels/:id/room-types', async (req) => run(req, (tx, ctx) => hot.roomTypes(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/hot/hotels/:id/room-types', { schema: body(['code', 'name', 'baseRate'], { code: str, name: str, baseRate: amount, maxGuests: { type: 'integer', minimum: 1, maximum: 20 } }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hot.addRoomType(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/hot/room-types/:id/seasons', { schema: body(['fromDate', 'toDate', 'rate'], { fromDate: date, toDate: date, rate: amount, name: { type: 'string', maxLength: 80 } }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hot.addSeasonalRate(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/hot/hotels/:id/rooms', {
    schema: body(['roomTypeId', 'rooms'], { roomTypeId: uuid, rooms: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'object', required: ['no'], additionalProperties: false, properties: { no: str, floor: { type: 'string' } } } } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hot.addRooms(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/hot/rooms/:id/housekeeping', { schema: body(['status'], { status: { enum: ['clean', 'dirty', 'inspected', 'out_of_order'] }, note: { type: 'string', maxLength: 300 } }) },
    async (req) => run(req, (tx, ctx) => hot.setHousekeeping(tx, ctx, req.params.id, req.body as B)));

  // --- Reservations and the front desk ---
  app.get<{ Params: P; Querystring: { from: string; to: string } }>('/v1/hot/hotels/:id/availability', {
    schema: { querystring: { type: 'object', required: ['from', 'to'], properties: { from: date, to: date } } },
  }, async (req) => run(req, (tx, ctx) => hot.availability(tx, ctx, req.params.id, req.query)));
  app.post<{ Params: P }>('/v1/hot/hotels/:id/quote', { schema: body(['roomTypeId', 'arrival', 'departure'], { roomTypeId: uuid, arrival: date, departure: date, rate: amount }) },
    async (req) => run(req, (tx, ctx) => hot.quote(tx, ctx, req.params.id, req.body as B)));
  app.get<{ Params: P }>('/v1/hot/hotels/:id/front-desk', async (req) => run(req, (tx, ctx) => hot.frontDesk(tx, ctx, req.params.id)));
  app.get<{ Params: P; Querystring: { status?: string; from?: string; to?: string; q?: string } }>('/v1/hot/hotels/:id/reservations',
    async (req) => run(req, (tx, ctx) => hot.listReservations(tx, ctx, req.params.id, req.query)));
  app.post<{ Params: P }>('/v1/hot/hotels/:id/reservations', {
    schema: body(['guestName', 'roomTypeId', 'arrival', 'departure'], { partyId: uuid, guestName: str, phone: { type: 'string', maxLength: 40 }, email: { type: 'string', maxLength: 200 },
      roomTypeId: uuid, arrival: date, departure: date, adults: { type: 'integer', minimum: 1, maximum: 20 }, children: { type: 'integer', minimum: 0, maximum: 20 }, rate: amount,
      source: { type: 'string', maxLength: 60 }, notes: { type: 'string', maxLength: 1000 } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hot.createReservation(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P }>('/v1/hot/reservations/:id', async (req) => run(req, (tx, ctx) => hot.getReservation(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/hot/reservations/:id/amend', {
    schema: body([], { arrival: date, departure: date, roomTypeId: uuid, rate: { type: ['number', 'null'], minimum: 0 }, guestName: str, phone: { type: 'string' }, email: { type: 'string' }, notes: { type: 'string' } }),
  }, async (req) => run(req, (tx, ctx) => hot.amendReservation(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/hot/reservations/:id/payments', { schema: body(['amount', 'method'], { amount: { type: 'number', exclusiveMinimum: 0 }, method, bankAccount: str, reference: { type: 'string', maxLength: 200 } }) },
    async (req) => run(req, (tx, ctx) => hot.takePayment(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/hot/reservations/:id/check-in', { schema: body([], { roomId: uuid }) }, async (req) => run(req, (tx, ctx) => hot.checkIn(tx, ctx, req.params.id, (req.body as B) ?? {})));
  app.post<{ Params: P }>('/v1/hot/reservations/:id/move', { schema: body(['roomId'], { roomId: uuid, rate: amount }) }, async (req) => run(req, (tx, ctx) => hot.moveRoom(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/hot/reservations/:id/charges', { schema: body(['description', 'amount'], { description: str, amount: { type: 'number' }, taxCode: str, account: str }) },
    async (req) => run(req, (tx, ctx) => hot.postExtra(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/hot/reservations/:id/check-out', { schema: body([], { ...pay, leaveOnAccount: { type: 'boolean' } }) },
    async (req) => run(req, (tx, ctx) => hot.checkOut(tx, ctx, req.params.id, (req.body as B) ?? {})));
  app.post<{ Params: P }>('/v1/hot/reservations/:id/cancel', { schema: body(['reason'], { reason: str, fee: amount, cash: amount, card: amount, refundTo: method }) },
    async (req) => run(req, (tx, ctx) => hot.cancelReservation(tx, ctx, req.params.id, req.body as B)));

  // --- Night audit and reports ---
  app.post<{ Params: P }>('/v1/hot/hotels/:id/night-audit', async (req) => run(req, (tx, ctx) => hot.nightAudit(tx, ctx, req.params.id)));
  app.get<{ Params: P; Querystring: { from: string; to: string } }>('/v1/hot/hotels/:id/report', {
    schema: { querystring: { type: 'object', required: ['from', 'to'], properties: { from: date, to: date } } },
  }, async (req) => run(req, (tx, ctx) => hot.hotelReport(tx, ctx, req.params.id, req.query)));
}
