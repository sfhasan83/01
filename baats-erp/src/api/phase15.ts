import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx, Tx } from '../core/db.ts';
import * as sch from '../sch/service.ts';

type Run = <T>(req: FastifyRequest, fn: (tx: Tx, ctx: Ctx) => Promise<T>) => Promise<T>;
type B = any; // bodies are validated by the route schemas
type P = { company: string; id: string; to: string };

const str = { type: 'string', minLength: 1 } as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
const amount = { type: 'number', minimum: 0 } as const;
const pct = { type: 'number', minimum: 0, maximum: 100 } as const;
const body = (required: string[], properties: Record<string, object>) =>
  ({ body: { type: 'object', required, properties, additionalProperties: false } });
const range = { schema: { querystring: { type: 'object', required: ['from', 'to'], properties: { from: date, to: date } } } };
const term = { type: 'object', required: ['name', 'startDate', 'endDate', 'dueDate'], additionalProperties: false, properties: { name: str, startDate: date, endDate: date, dueDate: date } };

/** Schools (v1): set-up, families and students, enrolment, attendance, term fees and collections. */
export function registerPhase15(app: FastifyInstance, run: Run): void {
  // --- Set-up ---
  app.get<{ Params: P }>('/v1/sch/companies/:company/schools', async (req) => run(req, (tx, ctx) => sch.listSchools(tx, ctx, req.params.company)));
  app.post<{ Params: P }>('/v1/sch/companies/:company/schools', {
    schema: body(['code', 'name', 'parentsPartyId'], { code: str, name: str, licenceNo: { type: 'string', maxLength: 60 }, parentsPartyId: uuid,
      siblingPcts: { type: 'array', minItems: 1, maxItems: 10, items: pct }, cashAccount: str, cardAccount: str }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => sch.createSchool(tx, ctx, { ...(req.body as B), companyId: req.params.company })); });
  app.get<{ Params: P }>('/v1/sch/schools/:id/years', async (req) => run(req, (tx, ctx) => sch.listYears(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/sch/schools/:id/years', { schema: body(['code', 'startDate', 'endDate', 'terms'], { code: str, startDate: date, endDate: date, terms: { type: 'array', minItems: 1, maxItems: 6, items: term } }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => sch.addYear(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/sch/years/:id/classes', { schema: body(['grade', 'name'], { grade: str, name: str, capacity: { type: 'integer', minimum: 1, maximum: 200 }, teacher: { type: 'string', maxLength: 120 } }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => sch.addClass(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P }>('/v1/sch/schools/:id/fee-items', async (req) => run(req, (tx, ctx) => sch.listFeeItems(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/sch/schools/:id/fee-items', {
    schema: body(['code', 'name', 'kind', 'taxCode'], { code: str, name: str, kind: { enum: ['tuition', 'transport', 'activity', 'books', 'uniform', 'other'] }, taxCode: str, siblingDiscount: { type: 'boolean' }, scholarship: { type: 'boolean' } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => sch.addFeeItem(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P }>('/v1/sch/years/:id/fee-plan', async (req) => run(req, (tx, ctx) => sch.feePlan(tx, ctx, req.params.id)));
  app.put<{ Params: P }>('/v1/sch/years/:id/fee-plan', {
    schema: body(['grade', 'fees'], { grade: str, fees: { type: 'array', maxItems: 30, items: { type: 'object', required: ['feeItemId', 'amount'], additionalProperties: false, properties: { feeItemId: uuid, amount } } } }),
  }, async (req) => run(req, (tx, ctx) => sch.setFeePlan(tx, ctx, req.params.id, req.body as B)));

  // --- Families, students and enrolment ---
  app.get<{ Params: P; Querystring: { q?: string } }>('/v1/sch/schools/:id/families', async (req) => run(req, (tx, ctx) => sch.listFamilies(tx, ctx, req.params.id, req.query.q ?? '')));
  app.post<{ Params: P }>('/v1/sch/schools/:id/families', { schema: body(['name', 'guardian'], { name: str, guardian: str, phone: { type: 'string', maxLength: 40 }, email: { type: 'string', maxLength: 200 }, payerPartyId: uuid }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => sch.createFamily(tx, ctx, req.params.id, req.body as B)); });
  app.patch<{ Params: P }>('/v1/sch/families/:id', { schema: body([], { name: str, guardian: str, phone: { type: 'string', maxLength: 40 }, email: { type: 'string', maxLength: 200 }, payerPartyId: { type: ['string', 'null'], format: 'uuid' } }) },
    async (req) => run(req, (tx, ctx) => sch.updateFamily(tx, ctx, req.params.id, req.body as B)));
  app.get<{ Params: P }>('/v1/sch/families/:id/statement', async (req) => run(req, (tx, ctx) => sch.familyStatement(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/sch/families/:id/students', { schema: body(['name', 'birthDate', 'joinedOn'], { name: str, birthDate: date, gender: { enum: ['female', 'male'] }, joinedOn: date }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => sch.registerStudent(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/sch/families/:id/payments', {
    schema: body(['amount', 'method', 'date'], { amount: { type: 'number', exclusiveMinimum: 0 }, method: { enum: ['cash', 'card', 'bank'] }, bankAccount: str, date, reference: { type: 'string', maxLength: 200 } }),
  }, async (req) => run(req, (tx, ctx) => sch.takePayment(tx, ctx, req.params.id, req.body as B)));
  app.get<{ Params: P }>('/v1/sch/students/:id', async (req) => run(req, (tx, ctx) => sch.getStudent(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/sch/students/:id/enrol', { schema: body(['classId'], { classId: uuid, scholarshipPct: pct, scholarshipReason: { type: 'string', maxLength: 300 } }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => sch.enrol(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/sch/students/:id/withdraw', {
    schema: body(['lastDay', 'reason'], { lastDay: date, reason: str, payBack: { type: 'object', required: ['method'], additionalProperties: false, properties: { method: { enum: ['cash', 'card', 'bank'] }, bankAccount: str } } }),
  }, async (req) => run(req, (tx, ctx) => sch.withdraw(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/sch/enrolments/:id/services', {
    schema: body(['feeItemId', 'amount'], { feeItemId: uuid, amount, fromTerm: { type: 'integer', minimum: 1, maximum: 6 }, toTerm: { type: 'integer', minimum: 1, maximum: 6 }, note: { type: 'string', maxLength: 200 } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => sch.addService(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P }>('/v1/sch/classes/:id', async (req) => run(req, (tx, ctx) => sch.classList(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/sch/classes/:id/promote/:to', async (req) => run(req, (tx, ctx) => sch.promote(tx, ctx, req.params.id, req.params.to)));

  // --- Attendance ---
  app.get<{ Params: P; Querystring: { date: string } }>('/v1/sch/classes/:id/register', { schema: { querystring: { type: 'object', required: ['date'], properties: { date } } } },
    async (req) => run(req, (tx, ctx) => sch.register(tx, ctx, req.params.id, req.query.date)));
  app.post<{ Params: P }>('/v1/sch/classes/:id/attendance', {
    schema: body(['date', 'marks'], { date, marks: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', required: ['studentId', 'status'], additionalProperties: false,
      properties: { studentId: uuid, status: { enum: ['present', 'absent', 'late', 'excused'] }, note: { type: 'string', maxLength: 200 } } } } }),
  }, async (req) => run(req, (tx, ctx) => sch.markAttendance(tx, ctx, req.params.id, req.body as B)));
  app.get<{ Params: P; Querystring: { from: string; to: string } }>('/v1/sch/classes/:id/attendance', range, async (req) => run(req, (tx, ctx) => sch.attendanceReport(tx, ctx, req.params.id, req.query)));

  // --- Fees ---
  app.post<{ Params: P }>('/v1/sch/terms/:id/bill', { schema: body(['date'], { date }) }, async (req) => run(req, (tx, ctx) => sch.billTerm(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/sch/schools/:id/earn', { schema: body(['through'], { through: date }) }, async (req) => run(req, (tx, ctx) => sch.earnFees(tx, ctx, req.params.id, req.body as B)));
  app.get<{ Params: P; Querystring: { asOf: string } }>('/v1/sch/schools/:id/defaulters', { schema: { querystring: { type: 'object', required: ['asOf'], properties: { asOf: date } } } },
    async (req) => run(req, (tx, ctx) => sch.feeDefaulters(tx, ctx, req.params.id, req.query.asOf)));
  app.get<{ Params: P }>('/v1/sch/years/:id/report', async (req) => run(req, (tx, ctx) => sch.schoolReport(tx, ctx, req.params.id)));
}
