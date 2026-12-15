import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Tx } from '../core/db.ts';
import { authorize } from '../iam/authz.ts';
import { company, post, resolveAccount, roundMoney } from '../fin/ledger.ts';
import { ensureRoleAccount } from '../fin/setup.ts';
import { allocateAdvance, createInvoice, outstanding, postInvoice, recordPayment, refundAdvance, unallocated } from '../fin/documents.ts';

/**
 * Hotels. A guest's stay is earned night by night and billed at check-out:
 *   night audit    Dr 1106 unbilled guest charges | Cr 4050 room revenue, 4045 service charge,
 *                  2330 tourism and municipality fees payable (net of tax, for each guest in house)
 *   extras         Dr 1106 | Cr 4055 other hotel revenue (or the account given), when they happen
 *   check-out      the folio becomes one tax invoice to whoever pays (the guests' account or a
 *                  company): Dr 1100 AR | Cr 1106 (clearing what was earned) | Cr output tax
 *   deposits       receipts on the payer's account, used against the invoice at check-out; any
 *                  unused part is paid back
 * Restaurant bills charged to the room are invoices of their own (see pos), paid at check-out with
 * the folio. A company's guests can leave their bill on the company's account (the city ledger).
 * Invoices and receipts are made in the name of the person who set up the hotel.
 */

const actingCtx = (h: any): Ctx => ({ tenantId: h.tenant_id, userId: h.acting_user_id });
const iso = (d: Date | string) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));
export const addDays = (date: string, n: number) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const nightsBetween = (from: string, to: string) => { const out: string[] = []; for (let d = from; d < to; d = addDays(d, 1)) out.push(d); return out; };
type Method = 'cash' | 'card' | 'bank';

async function hotel(tx: Tx, id: string) {
  const h = await one(tx, 'SELECT * FROM hot.hotels WHERE id = $1', [id]);
  if (!h) throw new NotFoundError('hotel');
  return { ...h, business_date: iso(h.business_date) };
}
async function reservation(tx: Tx, id: string, lock = false) {
  const r = await one(tx, `SELECT * FROM hot.reservations WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!r) throw new NotFoundError('reservation');
  return { ...r, arrival: iso(r.arrival), departure: iso(r.departure) };
}
async function taxRate(tx: Tx, companyId: string, code: string) {
  const c = await company(tx, companyId);
  const tc = await one(tx, 'SELECT rate, category FROM fin.tax_codes WHERE country_code = $1 AND code = $2 AND active', [c.country_code, code]);
  if (!tc) throw new ValidationError(`unknown tax code ${code}`);
  if (tc.category === 'reverse_charge') throw new ValidationError('reverse charge is for purchases');
  return Number(tc.rate);
}
async function customer(tx: Tx, partyId: string) {
  const p = await one(tx, 'SELECT id, name, status, is_customer FROM mdm.parties WHERE id = $1', [partyId]);
  if (!p?.is_customer || p.status !== 'active') throw new ValidationError('the payer must be an active customer');
  return p;
}
function methodAccount(h: any, method: Method, bankAccount?: string) {
  if (method === 'cash') return h.cash_account_id;
  if (method === 'card') return h.card_account_id;
  if (!bankAccount) throw new ValidationError('say which bank account the transfer went to');
  return bankAccount;
}

// --- Set-up ---------------------------------------------------------------------------------------
export interface HotelInput {
  companyId: string; code: string; name: string; guestPartyId: string; taxCode: string; serviceChargePct?: number;
  cityFeePct?: number; cityFeeTaxCode?: string; tourismFee?: number; tourismFeeTaxCode?: string; cashAccount?: string; cardAccount?: string; businessDate: string;
}

export async function createHotel(tx: Tx, ctx: Ctx, input: HotelInput) {
  await authorize(tx, ctx, 'hot.manage', { unitId: input.companyId });
  // The hotel's invoices and receipts are made in this person's name, so they must be able to make them.
  await authorize(tx, ctx, 'fin.invoice.post', { unitId: input.companyId, attrs: { amount: 0, kind: 'sales_invoice' } });
  await authorize(tx, ctx, 'fin.payment.post', { unitId: input.companyId, attrs: { amount: 0, kind: 'receipt' } });
  await customer(tx, input.guestPartyId);
  await taxRate(tx, input.companyId, input.taxCode);
  if ((input.cityFeePct ?? 0) > 0) await taxRate(tx, input.companyId, input.cityFeeTaxCode || input.taxCode);
  if ((input.tourismFee ?? 0) > 0) {
    if (!input.tourismFeeTaxCode) throw new ValidationError('give the tax code of the tourism fee (usually out of scope)');
    await taxRate(tx, input.companyId, input.tourismFeeTaxCode);
  }
  for (const role of ['guest_unbilled', 'room_revenue', 'hotel_revenue', 'service_charge', 'tourism_fees', 'card_clearing']) await ensureRoleAccount(tx, input.companyId, role);
  const cash = await resolveAccount(tx, input.companyId, input.cashAccount || 'role:cash');
  const card = await resolveAccount(tx, input.companyId, input.cardAccount || 'role:card_clearing');
  for (const a of [cash, card]) if (a.type !== 'asset' || !a.code.startsWith('10')) throw new ValidationError(`${a.code} is not a cash, bank or card clearing account`);
  if (await one(tx, 'SELECT 1 FROM hot.hotels WHERE company_id = $1 AND code = $2', [input.companyId, input.code])) throw new ConflictError(`hotel ${input.code} already exists`);
  return one(tx, `INSERT INTO hot.hotels (tenant_id, company_id, code, name, guest_party_id, tax_code, service_charge_pct, city_fee_pct, city_fee_tax_code, tourism_fee, tourism_fee_tax_code,
      cash_account_id, card_account_id, acting_user_id, business_date, created_by) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $13) RETURNING *`,
    [input.companyId, input.code, input.name, input.guestPartyId, input.taxCode, input.serviceChargePct ?? 0, input.cityFeePct ?? 0, input.cityFeeTaxCode || input.taxCode,
      input.tourismFee ?? 0, input.tourismFeeTaxCode ?? null, cash.id, card.id, ctx.userId, input.businessDate]);
}

export async function listHotels(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: companyId });
  return many(tx, `SELECT h.*, to_char(h.business_date, 'YYYY-MM-DD') AS business_date, p.name AS guest_party_name,
      (SELECT count(*) FROM hot.rooms r WHERE r.hotel_id = h.id AND r.active)::int AS rooms
    FROM hot.hotels h JOIN mdm.parties p ON p.id = h.guest_party_id WHERE h.company_id = $1 ORDER BY h.code`, [companyId]);
}

export async function addRoomType(tx: Tx, ctx: Ctx, hotelId: string, input: { code: string; name: string; baseRate: number; maxGuests?: number }) {
  const h = await hotel(tx, hotelId);
  await authorize(tx, ctx, 'hot.manage', { unitId: h.company_id });
  if (!(input.baseRate >= 0)) throw new ValidationError('the rate cannot be negative');
  if (await one(tx, 'SELECT 1 FROM hot.room_types WHERE hotel_id = $1 AND code = $2', [hotelId, input.code])) throw new ConflictError(`room type ${input.code} already exists`);
  return one(tx, 'INSERT INTO hot.room_types (tenant_id, hotel_id, code, name, base_rate, max_guests) VALUES (app.tenant(), $1, $2, $3, $4, $5) RETURNING *',
    [hotelId, input.code, input.name, input.baseRate, input.maxGuests ?? 2]);
}

/** A rate for a season (it wins over the base rate, and a later season over an earlier one where they overlap). */
export async function addSeasonalRate(tx: Tx, ctx: Ctx, roomTypeId: string, input: { fromDate: string; toDate: string; rate: number; name?: string }) {
  const t = await one(tx, 'SELECT t.*, h.company_id FROM hot.room_types t JOIN hot.hotels h ON h.id = t.hotel_id WHERE t.id = $1', [roomTypeId]);
  if (!t) throw new NotFoundError('room type');
  await authorize(tx, ctx, 'hot.manage', { unitId: t.company_id });
  if (input.toDate < input.fromDate) throw new ValidationError('the season ends before it starts');
  if (!(input.rate >= 0)) throw new ValidationError('the rate cannot be negative');
  return one(tx, 'INSERT INTO hot.seasonal_rates (tenant_id, room_type_id, from_date, to_date, rate, name) VALUES (app.tenant(), $1, $2, $3, $4, $5) RETURNING *',
    [roomTypeId, input.fromDate, input.toDate, input.rate, input.name ?? null]);
}

export async function addRooms(tx: Tx, ctx: Ctx, hotelId: string, input: { roomTypeId: string; rooms: Array<{ no: string; floor?: string }> }) {
  const h = await hotel(tx, hotelId);
  await authorize(tx, ctx, 'hot.manage', { unitId: h.company_id });
  if (!await one(tx, 'SELECT 1 FROM hot.room_types WHERE id = $1 AND hotel_id = $2', [input.roomTypeId, hotelId])) throw new ValidationError('the room type is not in this hotel');
  const out = [];
  for (const r of input.rooms ?? []) {
    if (await one(tx, 'SELECT 1 FROM hot.rooms WHERE hotel_id = $1 AND no = $2', [hotelId, r.no])) throw new ConflictError(`room ${r.no} already exists`);
    out.push(await one(tx, 'INSERT INTO hot.rooms (tenant_id, hotel_id, room_type_id, no, floor) VALUES (app.tenant(), $1, $2, $3, $4) RETURNING *', [hotelId, input.roomTypeId, r.no, r.floor ?? null]));
  }
  return out;
}

export async function roomTypes(tx: Tx, ctx: Ctx, hotelId: string) {
  const h = await hotel(tx, hotelId);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  const types = await many(tx, `SELECT t.*, (SELECT count(*) FROM hot.rooms r WHERE r.room_type_id = t.id AND r.active)::int AS rooms FROM hot.room_types t WHERE t.hotel_id = $1 ORDER BY t.code`, [hotelId]);
  const seasons = await many(tx, `SELECT s.*, to_char(s.from_date, 'YYYY-MM-DD') AS from_date, to_char(s.to_date, 'YYYY-MM-DD') AS to_date FROM hot.seasonal_rates s
    JOIN hot.room_types t ON t.id = s.room_type_id WHERE t.hotel_id = $1 ORDER BY s.from_date`, [hotelId]);
  return types.map((t) => ({ ...t, seasons: seasons.filter((s) => s.room_type_id === t.id) }));
}

/** Rooms that are clean (or inspected) can be given to guests; dirty ones after a departure; out of order ones are not sold. */
export async function setHousekeeping(tx: Tx, ctx: Ctx, roomId: string, input: { status: 'clean' | 'dirty' | 'inspected' | 'out_of_order'; note?: string }) {
  const r = await one(tx, 'SELECT r.*, h.company_id FROM hot.rooms r JOIN hot.hotels h ON h.id = r.hotel_id WHERE r.id = $1', [roomId]);
  if (!r) throw new NotFoundError('room');
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: r.company_id });
  if (input.status === 'out_of_order' && await one(tx, `SELECT 1 FROM hot.reservations WHERE room_id = $1 AND status = 'checked_in'`, [roomId])) {
    throw new ConflictError(`room ${r.no} has a guest in it: move the guest first`);
  }
  return one(tx, 'UPDATE hot.rooms SET housekeeping = $2, note = $3 WHERE id = $1 RETURNING *', [roomId, input.status, input.note ?? null]);
}

// --- Rates and availability ----------------------------------------------------------------------
async function nightlyRate(tx: Tx, roomTypeId: string, date: string) {
  const s = await one(tx, `SELECT rate FROM hot.seasonal_rates WHERE room_type_id = $1 AND $2::date BETWEEN from_date AND to_date ORDER BY from_date DESC, id DESC LIMIT 1`, [roomTypeId, date]);
  if (s) return Number(s.rate);
  return Number((await one(tx, 'SELECT base_rate FROM hot.room_types WHERE id = $1', [roomTypeId])).base_rate);
}

/** Rooms of each type free each night from one date to the day before another. */
export async function availability(tx: Tx, ctx: Ctx, hotelId: string, input: { from: string; to: string }) {
  const h = await hotel(tx, hotelId);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  if (!(input.to > input.from)) throw new ValidationError('the last date must be after the first');
  const nights = nightsBetween(input.from, input.to);
  if (nights.length > 62) throw new ValidationError('look at no more than 62 nights at a time');
  const types = await many(tx, `SELECT t.id, t.code, t.name, (SELECT count(*) FROM hot.rooms r WHERE r.room_type_id = t.id AND r.active AND r.housekeeping <> 'out_of_order')::int AS rooms
    FROM hot.room_types t WHERE t.hotel_id = $1 ORDER BY t.code`, [hotelId]);
  const out = [];
  for (const t of types) {
    const days = [];
    for (const d of nights) {
      const taken = Number((await one(tx, `SELECT count(*) AS n FROM hot.reservations WHERE room_type_id = $1 AND status IN ('booked','checked_in') AND arrival <= $2 AND departure > $2`, [t.id, d])).n);
      days.push({ date: d, free: t.rooms - taken, rate: await nightlyRate(tx, t.id, d) });
    }
    out.push({ ...t, nights: days, minFree: Math.min(...days.map((x) => x.free)) });
  }
  return out;
}

async function checkFree(tx: Tx, roomTypeId: string, from: string, to: string, exceptId: string | null = null) {
  const rooms = Number((await one(tx, `SELECT count(*) AS n FROM hot.rooms WHERE room_type_id = $1 AND active AND housekeeping <> 'out_of_order'`, [roomTypeId])).n);
  for (const d of nightsBetween(from, to)) {
    const taken = Number((await one(tx, `SELECT count(*) AS n FROM hot.reservations WHERE room_type_id = $1 AND status IN ('booked','checked_in') AND arrival <= $2 AND departure > $2
      AND ($3::uuid IS NULL OR id <> $3)`, [roomTypeId, d, exceptId])).n);
    if (taken >= rooms) throw new ConflictError(`no room of this type is free on ${d}`);
  }
}

/** What one night costs: the room, the service charge, the municipality fee and the tourism fee, each with its tax. */
async function nightCharges(tx: Tx, h: any, roomRate: number) {
  const out: Array<{ kind: string; description: string; net: number; taxCode: string; account: string }> = [];
  const room = roomMoney(roomRate);
  out.push({ kind: 'room', description: 'Room', net: room, taxCode: h.tax_code, account: 'role:room_revenue' });
  if (Number(h.service_charge_pct) > 0) out.push({ kind: 'service_charge', description: `Service charge ${Number(h.service_charge_pct)}%`, net: roomMoney(room * Number(h.service_charge_pct) / 100), taxCode: h.tax_code, account: 'role:service_charge' });
  if (Number(h.city_fee_pct) > 0) out.push({ kind: 'city_fee', description: `Municipality fee ${Number(h.city_fee_pct)}%`, net: roomMoney(room * Number(h.city_fee_pct) / 100), taxCode: h.city_fee_tax_code || h.tax_code, account: 'role:tourism_fees' });
  if (Number(h.tourism_fee) > 0) out.push({ kind: 'tourism_fee', description: 'Tourism fee', net: roomMoney(Number(h.tourism_fee)), taxCode: h.tourism_fee_tax_code, account: 'role:tourism_fees' });
  return out.filter((c) => c.net > 0);
}
const roomMoney = (n: number) => roundMoney(n);

/** The price of a stay before it is booked: each night with its charges and tax. */
async function quoteStay(tx: Tx, h: any, roomTypeId: string, arrival: string, departure: string, agreedRate: number | null) {
  const nights = [];
  let net = 0, tax = 0;
  for (const d of nightsBetween(arrival, departure)) {
    const rate = agreedRate ?? await nightlyRate(tx, roomTypeId, d);
    let nNet = 0, nTax = 0;
    for (const c of await nightCharges(tx, h, rate)) { nNet += c.net; nTax += roundMoney(c.net * await taxRate(tx, h.company_id, c.taxCode) / 100); }
    nights.push({ date: d, rate, net: roundMoney(nNet), tax: roundMoney(nTax), total: roundMoney(nNet + nTax) });
    net += nNet; tax += nTax;
  }
  return { nights, net: roundMoney(net), tax: roundMoney(tax), total: roundMoney(net + tax) };
}

export async function quote(tx: Tx, ctx: Ctx, hotelId: string, input: { roomTypeId: string; arrival: string; departure: string; rate?: number }) {
  const h = await hotel(tx, hotelId);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  if (!(input.departure > input.arrival)) throw new ValidationError('the departure must be after the arrival');
  return quoteStay(tx, h, input.roomTypeId, input.arrival, input.departure, input.rate ?? null);
}

// --- Reservations ------------------------------------------------------------------------------
export interface ReservationInput {
  partyId?: string; guestName: string; phone?: string; email?: string; roomTypeId: string; arrival: string; departure: string;
  adults?: number; children?: number; rate?: number; source?: string; notes?: string;
}

export async function createReservation(tx: Tx, ctx: Ctx, hotelId: string, input: ReservationInput) {
  const h = await hotel(tx, hotelId);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  if (!input.guestName?.trim()) throw new ValidationError('give the guest\'s name');
  if (!(input.departure > input.arrival)) throw new ValidationError('the departure must be after the arrival');
  if (input.arrival < h.business_date) throw new ValidationError(`the hotel's date is ${h.business_date}: a stay cannot start before it`);
  const t = await one(tx, 'SELECT * FROM hot.room_types WHERE id = $1 AND hotel_id = $2', [input.roomTypeId, hotelId]);
  if (!t) throw new ValidationError('the room type is not in this hotel');
  if ((input.adults ?? 1) + (input.children ?? 0) > t.max_guests) throw new ValidationError(`a ${t.name} takes ${t.max_guests} guests`);
  if (input.rate !== undefined && !(input.rate >= 0)) throw new ValidationError('the rate cannot be negative');
  const partyId = input.partyId ?? h.guest_party_id;
  await customer(tx, partyId);
  await tx.query('SELECT 1 FROM hot.hotels WHERE id = $1 FOR UPDATE', [hotelId]);   // one booking at a time per hotel, so two cannot take the last room
  await checkFree(tx, t.id, input.arrival, input.departure);
  const no = Number((await one(tx, 'SELECT coalesce(max(no), 1000) + 1 AS n FROM hot.reservations WHERE hotel_id = $1', [hotelId])).n);
  const r = await one(tx, `INSERT INTO hot.reservations (tenant_id, hotel_id, no, party_id, guest_name, phone, email, room_type_id, arrival, departure, adults, children, rate, source, notes, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
    [hotelId, no, partyId, input.guestName.trim(), input.phone ?? null, input.email ?? null, t.id, input.arrival, input.departure, input.adults ?? 1, input.children ?? 0,
      input.rate ?? null, input.source || 'direct', input.notes ?? null, ctx.userId]);
  return getReservation(tx, ctx, r.id);
}

export async function listReservations(tx: Tx, ctx: Ctx, hotelId: string, f: { status?: string; from?: string; to?: string; q?: string } = {}) {
  const h = await hotel(tx, hotelId);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  return many(tx, `SELECT r.*, to_char(r.arrival, 'YYYY-MM-DD') AS arrival, to_char(r.departure, 'YYYY-MM-DD') AS departure, t.code AS room_type, rm.no AS room_no, p.name AS payer
    FROM hot.reservations r JOIN hot.room_types t ON t.id = r.room_type_id LEFT JOIN hot.rooms rm ON rm.id = r.room_id JOIN mdm.parties p ON p.id = r.party_id
    WHERE r.hotel_id = $1 AND ($2::text IS NULL OR r.status = $2) AND ($3::date IS NULL OR r.departure >= $3) AND ($4::date IS NULL OR r.arrival <= $4)
      AND ($5::text IS NULL OR r.guest_name ILIKE '%' || $5 || '%' OR r.no::text = $5)
    ORDER BY r.arrival, r.no LIMIT 300`, [hotelId, f.status || null, f.from || null, f.to || null, f.q || null]);
}

/** The reservation with its folio: charges, restaurant bills charged to the room, payments, and what is still owed. */
export async function getReservation(tx: Tx, ctx: Ctx, id: string) {
  const r = await reservation(tx, id);
  const h = await hotel(tx, r.hotel_id);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  const t = await one(tx, 'SELECT code, name FROM hot.room_types WHERE id = $1', [r.room_type_id]);
  const room = r.room_id ? await one(tx, 'SELECT no, floor FROM hot.rooms WHERE id = $1', [r.room_id]) : null;
  const payer = await one(tx, 'SELECT id, code, name FROM mdm.parties WHERE id = $1', [r.party_id]);
  const charges = await many(tx, `SELECT c.*, to_char(c.date, 'YYYY-MM-DD') AS date, a.code AS account, i.no AS invoice_no FROM hot.charges c JOIN fin.accounts a ON a.id = c.account_id
    LEFT JOIN fin.invoices i ON i.id = c.invoice_id WHERE c.reservation_id = $1 ORDER BY c.date, c.created_at`, [id]);
  const rates = new Map<string, number>();
  for (const c of charges) if (!rates.has(c.tax_code)) rates.set(c.tax_code, await taxRate(tx, h.company_id, c.tax_code));
  const folio = charges.map((c) => ({ ...c, net: Number(c.net), tax: roundMoney(Number(c.net) * rates.get(c.tax_code)! / 100) })).map((c) => ({ ...c, total: roundMoney(c.net + c.tax) }));
  const restaurant = await many(tx, `SELECT s.id, s.invoice_id, i.no AS invoice_no, to_char(i.date, 'YYYY-MM-DD') AS date, rg.name AS outlet, s.gross::float AS amount
    FROM pos.sales s JOIN fin.invoices i ON i.id = s.invoice_id JOIN pos.registers rg ON rg.id = s.register_id WHERE s.reservation_id = $1 AND s.kind = 'sale' ORDER BY s.created_at`, [id]);
  for (const x of restaurant) x.open = await outstanding(tx, x.invoice_id);
  const payments = await many(tx, `SELECT hp.*, to_char(hp.date, 'YYYY-MM-DD') AS date, p.no AS payment_no FROM hot.payments hp JOIN fin.payments p ON p.id = hp.payment_id
    WHERE hp.reservation_id = $1 ORDER BY hp.created_at`, [id]);
  const charged = roundMoney(folio.reduce((s, c) => s + c.total, 0) + restaurant.reduce((s, x) => s + x.amount, 0));
  const paid = roundMoney(payments.reduce((s, p) => s + (p.kind === 'refund' ? -1 : 1) * Number(p.amount), 0));
  const inv = r.invoice_id ? await one(tx, 'SELECT id, no, gross_total FROM fin.invoices WHERE id = $1', [r.invoice_id]) : null;
  // Left on the payer's account (a company's guests): what is still open on the folio's invoices.
  const onAccount = r.status === 'checked_out' ? roundMoney((inv ? await outstanding(tx, inv.id) : 0) + restaurant.reduce((s, x) => s + x.open, 0)) : 0;
  const nights = nightsBetween(r.arrival, r.departure).length;
  const estimate = ['booked', 'checked_in'].includes(r.status) ? await quoteStay(tx, h, r.room_type_id, r.arrival, r.departure, r.rate === null ? null : Number(r.rate)) : null;
  return {
    reservation: r, hotel: { id: h.id, code: h.code, name: h.name, business_date: h.business_date, guest_party_id: h.guest_party_id },
    roomType: t, room, payer, nights, folio, restaurant, payments, invoice: inv, estimate,
    charged, paid, balance: roundMoney(charged - paid - (r.status === 'checked_out' ? onAccount : 0)), onAccount,
  };
}

/** A deposit or payment on account during the stay: a receipt on the payer's account, used against the bill at check-out. */
export async function takePayment(tx: Tx, ctx: Ctx, id: string, input: { amount: number; method: Method; bankAccount?: string; reference?: string }) {
  const r = await reservation(tx, id, true);
  const h = await hotel(tx, r.hotel_id);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  if (!['booked', 'checked_in'].includes(r.status)) throw new ConflictError(`the reservation is ${r.status.replace('_', ' ')}`);
  if (!(input.amount > 0)) throw new ValidationError('the amount must be positive');
  const pay = await recordPayment(tx, actingCtx(h), { companyId: h.company_id, kind: 'receipt', partyId: r.party_id, date: h.business_date,
    bankAccount: methodAccount(h, input.method, input.bankAccount), amount: input.amount, reference: input.reference || `${r.status === 'booked' ? 'Deposit' : 'Payment'}, reservation ${r.no}, ${r.guest_name}` });
  await tx.query(`INSERT INTO hot.payments (tenant_id, reservation_id, payment_id, kind, method, amount, date, created_by) VALUES (app.tenant(), $1, $2, 'deposit', $3, $4, $5, $6)`,
    [id, pay.id, input.method, pay.amount, h.business_date, ctx.userId]);
  return getReservation(tx, ctx, id);
}

export async function amendReservation(tx: Tx, ctx: Ctx, id: string, input: { departure?: string; arrival?: string; roomTypeId?: string; rate?: number | null; guestName?: string; phone?: string; email?: string; notes?: string }) {
  const r = await reservation(tx, id, true);
  const h = await hotel(tx, r.hotel_id);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  if (!['booked', 'checked_in'].includes(r.status)) throw new ConflictError(`the reservation is ${r.status.replace('_', ' ')}`);
  const arrival = input.arrival ?? r.arrival, departure = input.departure ?? r.departure, typeId = input.roomTypeId ?? r.room_type_id;
  if (r.status === 'checked_in' && (arrival !== r.arrival || typeId !== r.room_type_id)) throw new ValidationError('the guest is in house: only the departure can change (move rooms to change the room)');
  if (r.status === 'checked_in' && departure <= h.business_date) throw new ValidationError(`the departure cannot be before the hotel's date, ${h.business_date}: check the guest out instead`);
  if (!(departure > arrival)) throw new ValidationError('the departure must be after the arrival');
  if (r.status === 'booked' && arrival < h.business_date) throw new ValidationError(`the hotel's date is ${h.business_date}`);
  if (typeId !== r.room_type_id && !await one(tx, 'SELECT 1 FROM hot.room_types WHERE id = $1 AND hotel_id = $2', [typeId, h.id])) throw new ValidationError('the room type is not in this hotel');
  await tx.query('SELECT 1 FROM hot.hotels WHERE id = $1 FOR UPDATE', [h.id]);
  await checkFree(tx, typeId, arrival, departure, id);
  await tx.query(`UPDATE hot.reservations SET arrival = $2, departure = $3, room_type_id = $4, rate = CASE WHEN $5::boolean THEN $6::numeric ELSE rate END,
      guest_name = coalesce($7, guest_name), phone = coalesce($8, phone), email = coalesce($9, email), notes = coalesce($10, notes) WHERE id = $1`,
    [id, arrival, departure, typeId, input.rate !== undefined, input.rate ?? null, input.guestName ?? null, input.phone ?? null, input.email ?? null, input.notes ?? null]);
  return getReservation(tx, ctx, id);
}

async function freeRoom(tx: Tx, hotelId: string, roomTypeId: string, roomId?: string) {
  if (roomId) {
    const rm = await one(tx, 'SELECT * FROM hot.rooms WHERE id = $1 AND hotel_id = $2 AND active', [roomId, hotelId]);
    if (!rm) throw new ValidationError('the room is not in this hotel');
    if (rm.room_type_id !== roomTypeId) throw new ValidationError(`room ${rm.no} is another room type: change the reservation's room type first`);
    if (!['clean', 'inspected'].includes(rm.housekeeping)) throw new ConflictError(`room ${rm.no} is ${rm.housekeeping.replace('_', ' ')}`);
    if (await one(tx, `SELECT 1 FROM hot.reservations WHERE room_id = $1 AND status = 'checked_in'`, [rm.id])) throw new ConflictError(`room ${rm.no} has a guest in it`);
    return rm;
  }
  const rm = await one(tx, `SELECT * FROM hot.rooms r WHERE r.hotel_id = $1 AND r.room_type_id = $2 AND r.active AND r.housekeeping IN ('inspected','clean')
      AND NOT EXISTS (SELECT 1 FROM hot.reservations x WHERE x.room_id = r.id AND x.status = 'checked_in') ORDER BY r.housekeeping = 'inspected' DESC, r.no LIMIT 1`, [hotelId, roomTypeId]);
  if (!rm) throw new ConflictError('no clean room of this type is free: have one cleaned, or choose a room');
  return rm;
}

export async function checkIn(tx: Tx, ctx: Ctx, id: string, input: { roomId?: string } = {}) {
  const r = await reservation(tx, id, true);
  const h = await hotel(tx, r.hotel_id);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  if (r.status !== 'booked') throw new ConflictError(`the reservation is ${r.status.replace('_', ' ')}`);
  if (r.arrival !== h.business_date) throw new ValidationError(`the guest is due on ${r.arrival} and the hotel's date is ${h.business_date}: change the arrival first`);
  const rm = await freeRoom(tx, h.id, r.room_type_id, input.roomId);
  await tx.query(`UPDATE hot.reservations SET status = 'checked_in', room_id = $2, checked_in_at = now() WHERE id = $1`, [id, rm.id]);
  return getReservation(tx, ctx, id);
}

/** Move a guest in house to another room (of any type; the rate stays unless it is changed). */
export async function moveRoom(tx: Tx, ctx: Ctx, id: string, input: { roomId: string; rate?: number }) {
  const r = await reservation(tx, id, true);
  const h = await hotel(tx, r.hotel_id);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  if (r.status !== 'checked_in') throw new ConflictError('only a guest in house can move');
  const target = await one(tx, 'SELECT * FROM hot.rooms WHERE id = $1 AND hotel_id = $2', [input.roomId, h.id]);
  if (!target) throw new ValidationError('the room is not in this hotel');
  if (target.room_type_id !== r.room_type_id) await checkFree(tx, target.room_type_id, h.business_date, r.departure, id);
  const rm = await freeRoom(tx, h.id, target.room_type_id, target.id);
  const rate = input.rate ?? (r.rate === null ? null : Number(r.rate));
  await tx.query('UPDATE hot.rooms SET housekeeping = $2 WHERE id = $1', [r.room_id, 'dirty']);
  await tx.query('UPDATE hot.reservations SET room_id = $2, room_type_id = $3, rate = $4 WHERE id = $1', [id, rm.id, rm.room_type_id, rate]);
  return getReservation(tx, ctx, id);
}

/** Post the night's charges for a guest (inside the caller's journal). */
async function nightLines(tx: Tx, h: any, r: any, date: string, userId: string | null) {
  const rate = r.rate === null ? await nightlyRate(tx, r.room_type_id, date) : Number(r.rate);
  const made = [];
  for (const c of await nightCharges(tx, h, rate)) {
    const acc = await resolveAccount(tx, h.company_id, c.account);
    made.push(await one(tx, `INSERT INTO hot.charges (tenant_id, reservation_id, date, kind, description, net, tax_code, account_id, created_by)
      VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`, [r.id, date, c.kind, `${c.description}, night of ${date}`, c.net, c.taxCode, acc.id, userId]));
  }
  return made;
}
async function postCharges(tx: Tx, h: any, charges: any[], date: string, memo: string, source: { type: string; id: string }) {
  const net = roundMoney(charges.reduce((s, c) => s + Number(c.net), 0));
  if (!charges.length || net === 0 && charges.every((c) => Number(c.net) === 0)) return null;
  const byAcc = new Map<string, number>();
  for (const c of charges) byAcc.set(c.account_id, roundMoney((byAcc.get(c.account_id) ?? 0) + Number(c.net)));
  const lines: any[] = [];
  if (net >= 0) lines.push({ account: 'role:guest_unbilled', debit: net }); else lines.push({ account: 'role:guest_unbilled', credit: -net });
  for (const [acc, v] of byAcc) if (v > 0) lines.push({ account: acc, credit: v }); else if (v < 0) lines.push({ account: acc, debit: -v });
  const j = await post(tx, actingCtx(h), { companyId: h.company_id, type: 'hotel', date, memo, source, lines });
  await tx.query('UPDATE hot.charges SET journal_id = $2 WHERE id = ANY($1)', [charges.map((c) => c.id), j.id]);
  return j;
}

/** An extra on the folio (minibar, laundry, transfer...), or with hot.audit a correction (a negative amount) with its reason. */
export async function postExtra(tx: Tx, ctx: Ctx, id: string, input: { description: string; amount: number; taxCode?: string; account?: string }) {
  const r = await reservation(tx, id, true);
  const h = await hotel(tx, r.hotel_id);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  if (r.status !== 'checked_in') throw new ConflictError('charges go on the folio of a guest in house');
  if (!input.description?.trim()) throw new ValidationError('say what the charge is for');
  if (!input.amount) throw new ValidationError('give the amount (before tax)');
  const taxCode = input.taxCode || h.tax_code;
  await taxRate(tx, h.company_id, taxCode);
  if (input.amount < 0) {
    await authorize(tx, ctx, 'hot.audit', { unitId: h.company_id });
    const sameTax = (await many(tx, 'SELECT net FROM hot.charges WHERE reservation_id = $1 AND tax_code = $2 AND invoice_id IS NULL', [id, taxCode])).reduce((s, c) => s + Number(c.net), 0);
    if (sameTax + input.amount < -0.0005) throw new ValidationError(`a correction cannot take more off than was charged at tax ${taxCode} (${roundMoney(sameTax)})`);
  }
  const acc = await resolveAccount(tx, h.company_id, input.account || 'role:hotel_revenue');
  if (acc.type !== 'revenue' && acc.code !== (await resolveAccount(tx, h.company_id, 'role:tourism_fees')).code) throw new ValidationError(`${acc.code} is not a revenue account`);
  const c = await one(tx, `INSERT INTO hot.charges (tenant_id, reservation_id, date, kind, description, net, tax_code, account_id, created_by)
    VALUES (app.tenant(), $1, $2, 'extra', $3, $4, $5, $6, $7) RETURNING *`, [id, h.business_date, input.description.trim(), roundMoney(input.amount), taxCode, acc.id, ctx.userId]);
  await postCharges(tx, h, [c], h.business_date, `${input.amount < 0 ? 'Correction' : 'Charge'}, reservation ${r.no} ${r.guest_name}: ${input.description}`, { type: 'hot.charge', id: c.id });
  return getReservation(tx, ctx, id);
}

/**
 * Invoice what is on the folio and not yet invoiced (one line for each kind of charge and tax code),
 * use the payer's deposits on it and on the restaurant bills charged to the room, and take the rest.
 */
async function settle(tx: Tx, ctx: Ctx, h: any, r: any, input: { cash?: number; card?: number; bank?: number; bankAccount?: string; leaveOnAccount?: boolean; refundTo?: Method }, what: string) {
  const acting = actingCtx(h), date = h.business_date;
  const open = await many(tx, 'SELECT * FROM hot.charges WHERE reservation_id = $1 AND invoice_id IS NULL ORDER BY date, created_at', [r.id]);
  let inv: any = null;
  if (open.length) {
    const groups = new Map<string, { description: string; net: number; taxCode: string; nights: number }>();
    const label: Record<string, string> = { room: 'Room', service_charge: 'Service charge', city_fee: 'Municipality fee', tourism_fee: 'Tourism fee', cancellation: 'Cancellation fee', no_show: 'No-show charge' };
    for (const c of open) {
      const key = `${c.kind === 'extra' ? `extra:${c.description}` : c.kind}|${c.tax_code}`;
      const g = groups.get(key) ?? { description: c.kind === 'extra' ? c.description : label[c.kind], net: 0, taxCode: c.tax_code, nights: 0 };
      g.net = roundMoney(g.net + Number(c.net)); g.nights += c.kind === 'room' ? 1 : 0;
      groups.set(key, g);
    }
    const lines = [...groups.values()].filter((g) => g.net > 0.0005).map((g) => ({ description: g.nights > 1 ? `${g.description}, ${g.nights} nights` : g.description, quantity: 1, unitPrice: g.net,
      taxCode: g.taxCode, account: 'role:guest_unbilled' }));
    if ([...groups.values()].some((g) => g.net < -0.0005)) throw new ValidationError('a correction takes more off than was charged');
    if (lines.length) {
      const draft = await createInvoice(tx, acting, { companyId: h.company_id, kind: 'sales_invoice', partyId: r.party_id, date, dueDate: r.party_id === h.guest_party_id ? date : undefined,
        lines, source: { type: 'hot.reservation', id: r.id }, notes: `${h.name}: ${what}, reservation ${r.no}, ${r.guest_name}, ${r.arrival} to ${r.departure}` });
      inv = await postInvoice(tx, acting, draft.id);
      await tx.query('UPDATE hot.charges SET invoice_id = $2 WHERE id = ANY($1)', [open.map((c) => c.id), inv.id]);
    }
  }
  // What the folio owes: this invoice and the restaurant bills charged to the room that are still open.
  const docs: Array<{ id: string; open: number }> = [];
  if (inv) docs.push({ id: inv.id, open: await outstanding(tx, inv.id) });
  for (const x of await many(tx, `SELECT invoice_id FROM pos.sales WHERE reservation_id = $1 AND kind = 'sale' ORDER BY created_at`, [r.id])) {
    const o = await outstanding(tx, x.invoice_id); if (o > 0.0005) docs.push({ id: x.invoice_id, open: o });
  }
  // Deposits first.
  for (const d of await many(tx, `SELECT payment_id, method FROM hot.payments WHERE reservation_id = $1 AND kind = 'deposit' ORDER BY created_at`, [r.id])) {
    let free = await unallocated(tx, d.payment_id);
    for (const doc of docs) {
      if (free <= 0.0005) break;
      const amt = roundMoney(Math.min(free, doc.open)); if (amt <= 0.0005) continue;
      await allocateAdvance(tx, acting, { paymentId: d.payment_id, invoiceId: doc.id, amount: amt, date });
      doc.open = roundMoney(doc.open - amt); free = roundMoney(free - amt);
    }
  }
  const due = roundMoney(docs.reduce((s, d) => s + d.open, 0));
  const paying = roundMoney((input.cash ?? 0) + (input.card ?? 0) + (input.bank ?? 0));
  if (paying > due + 0.0005) throw new ValidationError(`${due.toFixed(2)} is due; ${paying.toFixed(2)} is more than that`);
  if (paying + 0.0005 < due && !(input.leaveOnAccount && r.party_id !== h.guest_party_id)) {
    throw new ValidationError(r.party_id === h.guest_party_id ? `${due.toFixed(2)} is due; ${paying.toFixed(2)} was paid` : `${due.toFixed(2)} is due: take it, or leave it on ${(await customer(tx, r.party_id)).name}'s account`);
  }
  for (const [method, amount] of [['cash', input.cash], ['card', input.card], ['bank', input.bank]] as Array<[Method, number | undefined]>) {
    let left = roundMoney(amount ?? 0); if (!(left > 0)) continue;
    const allocations = [];
    for (const doc of docs) { const a = roundMoney(Math.min(left, doc.open)); if (a > 0.0005) { allocations.push({ invoiceId: doc.id, amount: a }); doc.open = roundMoney(doc.open - a); left = roundMoney(left - a); } }
    const pay = await recordPayment(tx, acting, { companyId: h.company_id, kind: 'receipt', partyId: r.party_id, date, bankAccount: methodAccount(h, method, input.bankAccount),
      amount: roundMoney(amount!), reference: `${what}, reservation ${r.no}, ${r.guest_name}`, allocations });
    await tx.query(`INSERT INTO hot.payments (tenant_id, reservation_id, payment_id, kind, method, amount, date, created_by) VALUES (app.tenant(), $1, $2, 'settlement', $3, $4, $5, $6)`,
      [r.id, pay.id, method, pay.amount, date, ctx.userId]);
  }
  // Deposits not used are paid back, the way they came (or as the front desk says).
  for (const d of await many(tx, `SELECT payment_id, method FROM hot.payments WHERE reservation_id = $1 AND kind = 'deposit' ORDER BY created_at`, [r.id])) {
    const free = await unallocated(tx, d.payment_id);
    if (free <= 0.0005) continue;
    const method: Method = input.refundTo ?? d.method;
    const rf = await refundAdvance(tx, acting, { paymentId: d.payment_id, account: methodAccount(h, method, input.bankAccount), amount: free, date, reference: `Deposit not used, reservation ${r.no}, ${r.guest_name}` });
    await tx.query(`INSERT INTO hot.payments (tenant_id, reservation_id, payment_id, kind, method, amount, date, created_by) VALUES (app.tenant(), $1, $2, 'refund', $3, $4, $5, $6)`,
      [r.id, rf.id, method, free, date, ctx.userId]);
  }
  return inv;
}

/** Check the guest out on the hotel's date: an early departure shortens the stay; the folio is invoiced and paid (or left on a company's account). */
export async function checkOut(tx: Tx, ctx: Ctx, id: string, input: { cash?: number; card?: number; bank?: number; bankAccount?: string; leaveOnAccount?: boolean; refundTo?: Method } = {}) {
  const r = await reservation(tx, id, true);
  const h = await hotel(tx, r.hotel_id);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  if (r.status !== 'checked_in') throw new ConflictError('only a guest in house can check out');
  const date = h.business_date;
  // A guest who leaves on the day they came still pays for the night.
  if (date === r.arrival && !await one(tx, `SELECT 1 FROM hot.charges WHERE reservation_id = $1 AND kind = 'room'`, [id])) {
    const made = await nightLines(tx, h, r, date, ctx.userId);
    await postCharges(tx, h, made, date, `Day use, reservation ${r.no} ${r.guest_name}`, { type: 'hot.dayuse', id });
  }
  const departure = date > r.arrival ? date : addDays(r.arrival, 1);
  await tx.query('UPDATE hot.reservations SET departure = $2 WHERE id = $1', [id, departure]);
  const inv = await settle(tx, ctx, h, { ...r, departure }, input, 'Stay');
  await tx.query(`UPDATE hot.reservations SET status = 'checked_out', checked_out_at = now(), invoice_id = coalesce($2, invoice_id) WHERE id = $1`, [id, inv?.id ?? null]);
  await tx.query(`UPDATE hot.rooms SET housekeeping = 'dirty' WHERE id = $1`, [r.room_id]);
  return getReservation(tx, ctx, id);
}

/** Cancel a booking: a fee (if any) is invoiced and taken from the deposit, and the rest of the deposit is paid back. */
export async function cancelReservation(tx: Tx, ctx: Ctx, id: string, input: { reason: string; fee?: number; cash?: number; card?: number; refundTo?: Method }) {
  const r = await reservation(tx, id, true);
  const h = await hotel(tx, r.hotel_id);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  if (r.status !== 'booked') throw new ConflictError(`a ${r.status.replace('_', ' ')} reservation cannot be cancelled`);
  if (!input.reason?.trim()) throw new ValidationError('give the reason');
  if ((input.fee ?? 0) < 0) throw new ValidationError('the fee cannot be negative');
  if ((input.fee ?? 0) > 0) {
    const acc = await resolveAccount(tx, h.company_id, 'role:hotel_revenue');
    const c = await one(tx, `INSERT INTO hot.charges (tenant_id, reservation_id, date, kind, description, net, tax_code, account_id, created_by)
      VALUES (app.tenant(), $1, $2, 'cancellation', $3, $4, $5, $6, $7) RETURNING *`, [id, h.business_date, `Cancellation fee: ${input.reason}`, roundMoney(input.fee!), h.tax_code, acc.id, ctx.userId]);
    await postCharges(tx, h, [c], h.business_date, `Cancellation fee, reservation ${r.no} ${r.guest_name}`, { type: 'hot.charge', id: c.id });
  }
  const inv = await settle(tx, ctx, h, r, { cash: input.cash, card: input.card, refundTo: input.refundTo, leaveOnAccount: true }, 'Cancellation');
  await tx.query(`UPDATE hot.reservations SET status = 'cancelled', cancel_reason = $2, invoice_id = $3 WHERE id = $1`, [id, input.reason, inv?.id ?? null]);
  return getReservation(tx, ctx, id);
}

// --- Night audit ---------------------------------------------------------------------------------
/**
 * Close the hotel's day: guests due today who did not come become no-shows (charged one night,
 * up to their deposit), each guest in house is charged the night, the day's figures are kept,
 * and the hotel's date moves on. Guests who were due to leave must be checked out (or extended) first.
 */
export async function nightAudit(tx: Tx, ctx: Ctx, hotelId: string) {
  await tx.query('SELECT 1 FROM hot.hotels WHERE id = $1 FOR UPDATE', [hotelId]);
  const h = await hotel(tx, hotelId);
  await authorize(tx, ctx, 'hot.audit', { unitId: h.company_id });
  const date = h.business_date;
  const due = await many(tx, `SELECT no, guest_name FROM hot.reservations WHERE hotel_id = $1 AND status = 'checked_in' AND departure <= $2`, [hotelId, date]);
  if (due.length) throw new ConflictError(`${due.length} guest(s) due to leave are still in house (${due.map((d) => `${d.no} ${d.guest_name}`).join(', ')}): check them out or extend their stay`);
  // No-shows.
  let noShows = 0;
  for (const x of await many(tx, `SELECT id FROM hot.reservations WHERE hotel_id = $1 AND status = 'booked' AND arrival <= $2 FOR UPDATE`, [hotelId, date])) {
    const r = await reservation(tx, x.id);
    noShows++;
    const deposit = (await many(tx, `SELECT payment_id FROM hot.payments WHERE reservation_id = $1 AND kind = 'deposit'`, [r.id]));
    let free = 0; for (const d of deposit) free += await unallocated(tx, d.payment_id);
    if (free > 0.0005) {
      const rate = r.rate === null ? await nightlyRate(tx, r.room_type_id, r.arrival) : Number(r.rate);
      const rateTax = await taxRate(tx, h.company_id, h.tax_code);
      const fee = roundMoney(Math.min(rate, free / (1 + rateTax / 100)));
      const acc = await resolveAccount(tx, h.company_id, 'role:hotel_revenue');
      const c = await one(tx, `INSERT INTO hot.charges (tenant_id, reservation_id, date, kind, description, net, tax_code, account_id, created_by)
        VALUES (app.tenant(), $1, $2, 'no_show', 'No-show: first night', $3, $4, $5, $6) RETURNING *`, [r.id, date, fee, h.tax_code, acc.id, ctx.userId]);
      await postCharges(tx, h, [c], date, `No-show, reservation ${r.no} ${r.guest_name}`, { type: 'hot.charge', id: c.id });
      const inv = await settle(tx, ctx, h, r, { leaveOnAccount: true }, 'No-show');
      await tx.query('UPDATE hot.reservations SET invoice_id = $2 WHERE id = $1', [r.id, inv?.id ?? null]);
    }
    await tx.query(`UPDATE hot.reservations SET status = 'no_show' WHERE id = $1`, [r.id]);
  }
  // The night for each guest in house.
  const made = [];
  const inHouse = await many(tx, `SELECT id FROM hot.reservations WHERE hotel_id = $1 AND status = 'checked_in' AND arrival <= $2 AND departure > $2 ORDER BY no`, [hotelId, date]);
  for (const x of inHouse) {
    const r = await reservation(tx, x.id);
    if (await one(tx, `SELECT 1 FROM hot.charges WHERE reservation_id = $1 AND date = $2 AND kind = 'room'`, [r.id, date])) continue;
    made.push(...await nightLines(tx, h, r, date, ctx.userId));
  }
  const auditId = crypto.randomUUID();
  const j = await postCharges(tx, h, made, date, `Night audit ${date}: ${inHouse.length} room(s)`, { type: 'hot.audit', id: auditId });
  const available = Number((await one(tx, `SELECT count(*) AS n FROM hot.rooms WHERE hotel_id = $1 AND active AND housekeeping <> 'out_of_order'`, [hotelId])).n);
  const roomRevenue = roundMoney(made.filter((c) => c.kind === 'room').reduce((s, c) => s + Number(c.net), 0));
  await tx.query(`INSERT INTO hot.audits (tenant_id, id, hotel_id, date, rooms_sold, rooms_available, room_revenue, no_shows, journal_id, created_by)
    VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9)`, [auditId, hotelId, date, inHouse.length, available, roomRevenue, noShows, j?.id ?? null, ctx.userId]);
  await tx.query('UPDATE hot.hotels SET business_date = $2 WHERE id = $1', [hotelId, addDays(date, 1)]);
  return { date, nextDate: addDays(date, 1), roomsSold: inHouse.length, roomsAvailable: available, roomRevenue, charged: roundMoney(made.reduce((s, c) => s + Number(c.net), 0)),
    noShows, journalNo: j?.no ?? null, occupancyPct: available ? roundMoney(inHouse.length / available * 100) : 0, adr: inHouse.length ? roundMoney(roomRevenue / inHouse.length) : 0 };
}

// --- The front desk and reports ----------------------------------------------------------------
export async function frontDesk(tx: Tx, ctx: Ctx, hotelId: string) {
  const h = await hotel(tx, hotelId);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  const date = h.business_date;
  const list = (where: string) => many(tx, `SELECT r.id, r.no, r.guest_name, r.status, r.adults, r.children, to_char(r.arrival, 'YYYY-MM-DD') AS arrival, to_char(r.departure, 'YYYY-MM-DD') AS departure,
      t.code AS room_type, rm.no AS room_no, p.name AS payer, r.party_id = $3 AS own_account
    FROM hot.reservations r JOIN hot.room_types t ON t.id = r.room_type_id LEFT JOIN hot.rooms rm ON rm.id = r.room_id JOIN mdm.parties p ON p.id = r.party_id
    WHERE r.hotel_id = $1 AND ${where} ORDER BY rm.no NULLS LAST, r.no`, [hotelId, date, h.guest_party_id]);
  const [arrivals, inHouse, departures] = await Promise.resolve().then(async () => [
    await list(`r.status = 'booked' AND r.arrival = $2::date`), await list(`r.status = 'checked_in' AND $2::date IS NOT NULL`), await list(`r.status = 'checked_in' AND r.departure <= $2::date`)]);
  const rooms = await many(tx, `SELECT rm.id, rm.no, rm.floor, rm.housekeeping, rm.note, t.code AS room_type, x.id AS reservation_id, x.guest_name, to_char(x.departure, 'YYYY-MM-DD') AS departure
    FROM hot.rooms rm JOIN hot.room_types t ON t.id = rm.room_type_id LEFT JOIN hot.reservations x ON x.room_id = rm.id AND x.status = 'checked_in'
    WHERE rm.hotel_id = $1 AND rm.active ORDER BY rm.floor NULLS LAST, rm.no`, [hotelId]);
  const sellable = rooms.filter((r) => r.housekeeping !== 'out_of_order').length;
  return { hotel: { ...h }, date, arrivals, inHouse, departures, rooms,
    summary: { rooms: rooms.length, sellable, occupied: inHouse.length, occupancyPct: sellable ? roundMoney(inHouse.length / sellable * 100) : 0,
      arrivals: arrivals.length, departures: departures.length, dirty: rooms.filter((r) => r.housekeeping === 'dirty').length, outOfOrder: rooms.length - sellable } };
}

/** Guests in house in the company's hotels, for charging a restaurant bill to a room. */
export async function inHouseGuests(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'pos.sell', { unitId: companyId });
  return many(tx, `SELECT r.id, r.no, r.guest_name, rm.no AS room_no, h.code AS hotel_code, h.name AS hotel_name FROM hot.reservations r JOIN hot.hotels h ON h.id = r.hotel_id
    JOIN hot.rooms rm ON rm.id = r.room_id WHERE h.company_id = $1 AND r.status = 'checked_in' ORDER BY h.code, rm.no`, [companyId]);
}

/** Occupancy, average daily rate (ADR) and revenue per available room (RevPAR), night by night from the audits. */
export async function hotelReport(tx: Tx, ctx: Ctx, hotelId: string, input: { from: string; to: string }) {
  const h = await hotel(tx, hotelId);
  await authorize(tx, ctx, 'hot.frontdesk', { unitId: h.company_id });
  const days = (await many(tx, `SELECT to_char(date, 'YYYY-MM-DD') AS date, rooms_sold, rooms_available, room_revenue::float, no_shows FROM hot.audits WHERE hotel_id = $1 AND date BETWEEN $2 AND $3 ORDER BY date`,
    [hotelId, input.from, input.to])).map((d) => ({ ...d, occupancyPct: d.rooms_available ? roundMoney(d.rooms_sold / d.rooms_available * 100) : 0,
    adr: d.rooms_sold ? roundMoney(d.room_revenue / d.rooms_sold) : 0, revpar: d.rooms_available ? roundMoney(d.room_revenue / d.rooms_available) : 0 }));
  const sold = days.reduce((s, d) => s + d.rooms_sold, 0), avail = days.reduce((s, d) => s + d.rooms_available, 0), rev = roundMoney(days.reduce((s, d) => s + d.room_revenue, 0));
  const other = await one(tx, `SELECT coalesce(sum(c.net) FILTER (WHERE c.kind = 'service_charge'), 0)::float AS service, coalesce(sum(c.net) FILTER (WHERE c.kind IN ('city_fee','tourism_fee')), 0)::float AS fees,
      coalesce(sum(c.net) FILTER (WHERE c.kind IN ('extra','cancellation','no_show')), 0)::float AS extras
    FROM hot.charges c JOIN hot.reservations r ON r.id = c.reservation_id WHERE r.hotel_id = $1 AND c.date BETWEEN $2 AND $3`, [hotelId, input.from, input.to]);
  const fnb = await one(tx, `SELECT coalesce(sum(s.net), 0)::float AS v FROM pos.sales s JOIN hot.reservations r ON r.id = s.reservation_id
    JOIN fin.invoices i ON i.id = s.invoice_id WHERE r.hotel_id = $1 AND i.date BETWEEN $2 AND $3`, [hotelId, input.from, input.to]);
  return { days, totals: { roomsSold: sold, roomsAvailable: avail, roomRevenue: rev, occupancyPct: avail ? roundMoney(sold / avail * 100) : 0, adr: sold ? roundMoney(rev / sold) : 0,
    revpar: avail ? roundMoney(rev / avail) : 0, serviceCharge: roundMoney(other.service), fees: roundMoney(other.fees), extras: roundMoney(other.extras), restaurantCharged: roundMoney(fnb.v) } };
}
