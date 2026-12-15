import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx, Tx } from '../core/db.ts';
import * as hc from '../hc/service.ts';

type Run = <T>(req: FastifyRequest, fn: (tx: Tx, ctx: Ctx) => Promise<T>) => Promise<T>;
type B = any; // bodies are validated by the route schemas
type P = { company: string; id: string };

const str = { type: 'string', minLength: 1 } as const;
const opt = (max: number) => ({ type: ['string', 'null'], maxLength: max }) as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
const amount = { type: 'number', minimum: 0 } as const;
const kind = { enum: ['consultation', 'procedure', 'lab', 'imaging', 'drug', 'other'] } as const;
const body = (required: string[], properties: Record<string, object>) =>
  ({ body: { type: 'object', required, properties, additionalProperties: false } });
const patient = {
  name: str, birthDate: date, gender: { enum: ['female', 'male', 'other'] }, phone: opt(40), email: opt(200), nationalId: opt(40),
  planId: { type: ['string', 'null'], format: 'uuid' }, policyNo: opt(60), policyExpiry: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, allergies: opt(1000),
};
const range = { schema: { querystring: { type: 'object', required: ['from', 'to'], properties: { from: date, to: date } } } };

/** Clinics (v1): set-up, patients, appointments, visits and billing, insurance claims and reports. */
export function registerPhase14(app: FastifyInstance, run: Run): void {
  // --- Set-up ---
  app.get<{ Params: P }>('/v1/hc/companies/:company/clinics', async (req) => run(req, (tx, ctx) => hc.listClinics(tx, ctx, req.params.company)));
  app.post<{ Params: P }>('/v1/hc/companies/:company/clinics', {
    schema: body(['code', 'name', 'selfPayPartyId'], { code: str, name: str, licenceNo: { type: 'string', maxLength: 60 }, selfPayPartyId: uuid, warehouseId: uuid, cashAccount: str, cardAccount: str }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hc.createClinic(tx, ctx, { ...(req.body as B), companyId: req.params.company })); });
  app.get<{ Params: P }>('/v1/hc/clinics/:id/practitioners', async (req) => run(req, (tx, ctx) => hc.listPractitioners(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/hc/clinics/:id/practitioners', {
    schema: body(['name', 'specialty'], { name: str, specialty: str, licenceNo: { type: 'string', maxLength: 60 }, slotMinutes: { type: 'integer', minimum: 5, maximum: 240 } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hc.addPractitioner(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P }>('/v1/hc/clinics/:id/services', async (req) => run(req, (tx, ctx) => hc.listServices(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/hc/clinics/:id/services', {
    schema: body(['code', 'name', 'kind', 'price', 'taxCode'], { code: str, name: str, kind, price: amount, taxCode: str, itemId: uuid, needsApproval: { type: 'boolean' } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hc.addService(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P }>('/v1/hc/companies/:company/plans', async (req) => run(req, (tx, ctx) => hc.listPlans(tx, ctx, req.params.company)));
  app.post<{ Params: P }>('/v1/hc/companies/:company/plans', {
    schema: body(['payerId', 'name'], { payerId: uuid, name: str, copayPct: { type: 'number', minimum: 0, maximum: 100 }, copayMax: { type: ['number', 'null'], minimum: 0 },
      excludedKinds: { type: 'array', items: kind, uniqueItems: true } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hc.createPlan(tx, ctx, req.params.company, req.body as B)); });

  // --- Patients and appointments ---
  app.get<{ Params: P; Querystring: { q?: string } }>('/v1/hc/companies/:company/patients', async (req) => run(req, (tx, ctx) => hc.findPatients(tx, ctx, req.params.company, req.query.q ?? '')));
  app.post<{ Params: P }>('/v1/hc/companies/:company/patients', { schema: body(['name'], patient) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hc.registerPatient(tx, ctx, req.params.company, req.body as B)); });
  app.get<{ Params: P }>('/v1/hc/patients/:id', async (req) => run(req, (tx, ctx) => hc.getPatient(tx, ctx, req.params.id)));
  app.patch<{ Params: P }>('/v1/hc/patients/:id', { schema: body([], patient) }, async (req) => run(req, (tx, ctx) => hc.updatePatient(tx, ctx, req.params.id, req.body as B)));
  app.get<{ Params: P; Querystring: { date: string } }>('/v1/hc/clinics/:id/schedule', {
    schema: { querystring: { type: 'object', required: ['date'], properties: { date } } },
  }, async (req) => run(req, (tx, ctx) => hc.schedule(tx, ctx, req.params.id, req.query.date)));
  app.post<{ Params: P }>('/v1/hc/clinics/:id/appointments', {
    schema: body(['patientId', 'practitionerId', 'date', 'startTime'], { patientId: uuid, practitionerId: uuid, date, startTime: { type: 'string', pattern: '^\\d{2}:\\d{2}$' },
      minutes: { type: 'integer', minimum: 5, maximum: 480 }, reason: { type: 'string', maxLength: 300 } }),
  }, async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hc.bookAppointment(tx, ctx, req.params.id, req.body as B)); });
  app.post<{ Params: P }>('/v1/hc/appointments/:id/arrive', async (req) => run(req, (tx, ctx) => hc.arrive(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/hc/appointments/:id/status', { schema: body(['status'], { status: { enum: ['cancelled', 'no_show'] } }) },
    async (req) => run(req, (tx, ctx) => hc.setAppointmentStatus(tx, ctx, req.params.id, (req.body as B).status)));

  // --- Visits and billing ---
  app.get<{ Params: P; Querystring: { date?: string; status?: string } }>('/v1/hc/clinics/:id/encounters', async (req) => run(req, (tx, ctx) => hc.listEncounters(tx, ctx, req.params.id, req.query)));
  app.post<{ Params: P }>('/v1/hc/clinics/:id/encounters', { schema: body(['patientId', 'practitionerId', 'date'], { patientId: uuid, practitionerId: uuid, date }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hc.openEncounter(tx, ctx, req.params.id, req.body as B)); });
  app.get<{ Params: P }>('/v1/hc/encounters/:id', async (req) => run(req, (tx, ctx) => hc.getEncounter(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/hc/encounters/:id/clinical', {
    schema: body([], { complaint: { type: 'string', maxLength: 2000 }, notes: { type: 'string', maxLength: 20000 }, vitals: { type: 'object' },
      diagnoses: { type: 'array', maxItems: 12, items: { type: 'object', required: ['code'], additionalProperties: false, properties: { code: str, description: { type: 'string', maxLength: 200 } } } } }),
  }, async (req) => run(req, (tx, ctx) => hc.recordClinical(tx, ctx, req.params.id, req.body as B)));
  app.post<{ Params: P }>('/v1/hc/encounters/:id/lines', { schema: body(['serviceId'], { serviceId: uuid, qty: { type: 'number', exclusiveMinimum: 0 }, approvalNo: { type: 'string', maxLength: 60 } }) },
    async (req, reply) => { reply.status(201); return run(req, (tx, ctx) => hc.addLine(tx, ctx, req.params.id, req.body as B)); });
  app.delete<{ Params: P }>('/v1/hc/encounter-lines/:id', async (req) => run(req, (tx, ctx) => hc.removeLine(tx, ctx, req.params.id)));
  app.post<{ Params: P }>('/v1/hc/encounters/:id/bill', { schema: body([], { cash: amount, card: amount }) }, async (req) => run(req, (tx, ctx) => hc.bill(tx, ctx, req.params.id, (req.body as B) ?? {})));
  app.post<{ Params: P }>('/v1/hc/encounters/:id/cancel', async (req) => run(req, (tx, ctx) => hc.cancelEncounter(tx, ctx, req.params.id)));
  app.get<{ Params: P }>('/v1/hc/encounters/:id/receipt', async (req) => run(req, (tx, ctx) => hc.receipt(tx, ctx, req.params.id)));

  // --- Claims and reports ---
  app.get<{ Params: P; Querystring: { status?: string; payerId?: string } }>('/v1/hc/companies/:company/claims', async (req) => run(req, (tx, ctx) => hc.listClaims(tx, ctx, req.params.company, req.query)));
  app.post<{ Params: P }>('/v1/hc/companies/:company/claims/submit', {
    schema: body(['claimIds', 'batchRef', 'date'], { claimIds: { type: 'array', minItems: 1, maxItems: 500, items: uuid }, batchRef: str, date }),
  }, async (req) => run(req, (tx, ctx) => hc.submitClaims(tx, ctx, req.params.company, req.body as B)));
  app.post<{ Params: P }>('/v1/hc/claims/:id/remittance', {
    schema: body(['date'], { date, paid: amount, rejected: amount, bankAccount: str, reason: { type: 'string', maxLength: 300 }, reference: { type: 'string', maxLength: 200 } }),
  }, async (req) => run(req, (tx, ctx) => hc.recordRemittance(tx, ctx, req.params.id, req.body as B)));
  app.get<{ Params: P; Querystring: { asOf: string } }>('/v1/hc/companies/:company/claims-aging', {
    schema: { querystring: { type: 'object', required: ['asOf'], properties: { asOf: date } } },
  }, async (req) => run(req, (tx, ctx) => hc.claimsAging(tx, ctx, req.params.company, req.query.asOf)));
  app.get<{ Params: P; Querystring: { from: string; to: string } }>('/v1/hc/clinics/:id/report', range, async (req) => run(req, (tx, ctx) => hc.clinicReport(tx, ctx, req.params.id, req.query)));
}
