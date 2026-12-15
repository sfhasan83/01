import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { many, one, type Ctx } from '../src/core/db.ts';
import * as setup from '../src/fin/setup.ts';
import * as docs from '../src/fin/documents.ts';
import * as mdm from '../src/mdm/service.ts';
import * as inv from '../src/inv/service.ts';
import * as pos from '../src/pos/service.ts';
import * as hot from '../src/hot/service.ts';
import { buildServer } from '../src/api/server.ts';
import { createTestDb, giveRole, PASSWORD, seedOrg, type Seed, type TestDb } from './helpers.ts';

/**
 * Phase 6k: hotels. Rooms booked against availability, a deposit, check-in to
 * clean rooms, extras and a restaurant bill charged to the room, night audits
 * that earn each night (room, service charge, municipality and tourism fees),
 * check-outs paid in full or left on a company's account, a no-show charged
 * from its deposit and a cancellation with a fee. Each step is checked against
 * the ledger, and unbilled guest charges come back to nil.
 */

let t: TestDb;
let s: Seed;
let admin: Ctx;
let co: string, guests: string, acme: string, h: any, dlx: any, ste: any;
const rooms: Record<string, string> = {};
const tx = <T>(ctx: Ctx, fn: (tx: any) => Promise<T>) => t.db.withTenant(ctx, fn);
const balance = (codes: string[]) => tx(admin, async (q) =>
  Number((await one(q, `SELECT coalesce(sum(l.debit - l.credit), 0) AS b FROM fin.journal_lines l
     JOIN fin.journals j ON j.id = l.journal_id AND j.status = 'posted' JOIN fin.accounts a ON a.id = l.account_id
    WHERE a.company_id = $1 AND a.code = ANY($2)`, [co, codes])).b));
const party = (code: string) => tx(admin, async (q) => (await one(q, `INSERT INTO mdm.parties (tenant_id, code, name, normalized_name, is_customer,
    country_code, currency_code, owner_unit_id, status) VALUES (app.tenant(), $1, $1, lower($1), true, 'AE', 'AED', $2, 'active') RETURNING id`, [code, co])).id as string);
const fails = async (p: Promise<unknown>, re_: RegExp) => { await assert.rejects(p, (e: any) => { assert.match(e.message, re_); return true; }); };
const r2 = (n: number) => Math.round(n * 100) / 100;
const res: Record<string, any> = {};
const book = (key: string, input: any) => tx(admin, async (q) => { res[key] = (await hot.createReservation(q, admin, h.id, input)).reservation; return res[key]; });
const get = (key: string) => tx(admin, (q) => hot.getReservation(q, admin, res[key].id));

before(async () => {
  t = await createTestDb();
  s = await seedOrg(t.db);
  admin = s.adminCtx;
  co = s.units.uae;
  await tx(admin, (q) => setup.setupCompany(q, admin, { unitId: co, legalName: 'Acme UAE LLC', openFrom: '2026-01-01' }));
  guests = await party('Hotel guests');
  acme = await party('Gulf Petroleum LLC');
});
after(async () => { await t.drop(); });

describe('Phase 6k hotels: from booking to check-out', () => {
  it('sets up the hotel, its rooms and rates, and quotes a stay night by night', async () => {
    await fails(tx(admin, (q) => hot.createHotel(q, admin, { companyId: co, code: 'MAR', name: 'Marina Hotel', guestPartyId: guests, taxCode: 'SR', tourismFee: 15, businessDate: '2026-04-01' })), /tax code of the tourism fee/);
    h = await tx(admin, (q) => hot.createHotel(q, admin, { companyId: co, code: 'MAR', name: 'Marina Hotel', guestPartyId: guests, taxCode: 'SR', serviceChargePct: 10,
      cityFeePct: 7, tourismFee: 15, tourismFeeTaxCode: 'OS', businessDate: '2026-04-01' }));
    dlx = await tx(admin, (q) => hot.addRoomType(q, admin, h.id, { code: 'DLX', name: 'Deluxe room', baseRate: 500, maxGuests: 2 }));
    ste = await tx(admin, (q) => hot.addRoomType(q, admin, h.id, { code: 'STE', name: 'Suite', baseRate: 900, maxGuests: 4 }));
    await tx(admin, (q) => hot.addSeasonalRate(q, admin, dlx.id, { fromDate: '2026-04-03', toDate: '2026-04-04', rate: 600, name: 'Weekend' }));
    for (const x of await tx(admin, (q) => hot.addRooms(q, admin, h.id, { roomTypeId: dlx.id, rooms: [{ no: '101', floor: '1' }, { no: '102', floor: '1' }] }))) rooms[x.no] = x.id;
    for (const x of await tx(admin, (q) => hot.addRooms(q, admin, h.id, { roomTypeId: ste.id, rooms: [{ no: '201', floor: '2' }] }))) rooms[x.no] = x.id;
    await fails(tx(admin, (q) => hot.addRooms(q, admin, h.id, { roomTypeId: dlx.id, rooms: [{ no: '101' }] })), /already exists/);
    const qt = await tx(admin, (q) => hot.quote(q, admin, h.id, { roomTypeId: dlx.id, arrival: '2026-04-01', departure: '2026-04-04' }));
    // 500 + 10% service + 7% municipality + 15 tourism, VAT 5% on all but the tourism fee: 629.25; the weekend night at 600: 752.10.
    assert.deepEqual(qt.nights.map((n: any) => n.total), [629.25, 629.25, 752.1]);
    assert.equal(qt.total, 2010.6);
  });

  it('books against availability and takes a deposit', async () => {
    await book('A', { guestName: 'Sara Ali', roomTypeId: dlx.id, arrival: '2026-04-01', departure: '2026-04-03', adults: 2, phone: '+971500000001' });
    await book('B', { guestName: 'John Smith', roomTypeId: dlx.id, arrival: '2026-04-01', departure: '2026-04-02' });
    await fails(book('X', { guestName: 'Late', roomTypeId: dlx.id, arrival: '2026-04-01', departure: '2026-04-02' }), /no room of this type is free on 2026-04-01/);
    await fails(book('X', { guestName: 'Big family', roomTypeId: dlx.id, arrival: '2026-04-05', departure: '2026-04-06', adults: 2, children: 2 }), /takes 2 guests/);
    await fails(book('X', { guestName: 'Past', roomTypeId: dlx.id, arrival: '2026-03-30', departure: '2026-04-02' }), /cannot start before/);
    await book('D', { guestName: 'Omar Haddad', partyId: acme, roomTypeId: ste.id, arrival: '2026-04-01', departure: '2026-04-03', rate: 800, source: 'corporate' });
    await book('E', { guestName: 'Mia Chen', roomTypeId: dlx.id, arrival: '2026-04-02', departure: '2026-04-03' });
    const av = await tx(admin, (q) => hot.availability(q, admin, h.id, { from: '2026-04-01', to: '2026-04-04' }));
    assert.deepEqual(av.find((x: any) => x.code === 'DLX').nights.map((n: any) => n.free), [0, 0, 2]);
    assert.deepEqual(av.find((x: any) => x.code === 'DLX').nights.map((n: any) => n.rate), [500, 500, 600]);
    const g = await tx(admin, (q) => hot.takePayment(q, admin, res.A.id, { amount: 300, method: 'card' }));
    assert.equal(g.paid, 300);
    assert.equal(await balance(['1046']), 300);
  });

  it('checks guests in to clean rooms of their type', async () => {
    let a = await tx(admin, (q) => hot.checkIn(q, admin, res.A.id));
    assert.equal(a.room.no, '101'); assert.equal(a.reservation.status, 'checked_in');
    await fails(tx(admin, (q) => hot.checkIn(q, admin, res.B.id, { roomId: rooms['101'] })), /has a guest in it/);
    await fails(tx(admin, (q) => hot.checkIn(q, admin, res.B.id, { roomId: rooms['201'] })), /another room type/);
    assert.equal((await tx(admin, (q) => hot.checkIn(q, admin, res.B.id))).room.no, '102');
    assert.equal((await tx(admin, (q) => hot.checkIn(q, admin, res.D.id))).room.no, '201');
    await fails(tx(admin, (q) => hot.checkIn(q, admin, res.E.id)), /due on 2026-04-02/);
    await fails(tx(admin, (q) => hot.setHousekeeping(q, admin, rooms['101'], { status: 'out_of_order' })), /has a guest/);
    a = await tx(admin, (q) => hot.postExtra(q, admin, res.A.id, { description: 'Minibar', amount: 40 }));
    assert.equal(a.folio.at(-1).total, 42);
    assert.equal(await balance(['4055']), -40);
  });

  it('charges a restaurant bill to the room', async () => {
    let water = '', till: any;
    await tx(admin, async (q) => {
      await mdm.createUom(q, admin, { code: 'EA', name: 'Each' });
      const item = await mdm.createItem(q, admin, { code: 'WATER', name: 'Water', itemType: 'stock', baseUom: 'EA' });
      const wh = await inv.createWarehouse(q, admin, { companyId: co, code: 'BAR', name: 'Pool bar' });
      await inv.openingStock(q, admin, { companyId: co, warehouseId: wh.id, date: '2026-01-01', lines: [{ itemId: item.id, qty: 50, unitCost: 1 }] });
      water = (await pos.saveProduct(q, admin, co, { itemId: item.id, kind: 'goods', price: 2.1, taxCode: 'SR' })).id;
      till = await pos.createRegister(q, admin, { companyId: co, code: 'POOL', name: 'Pool bar', kind: 'retail', warehouseId: wh.id, customerId: guests });
    });
    const sh = await tx(admin, (q) => pos.openShift(q, admin, till.id, { openingFloat: 0, date: '2026-04-01' }));
    const ih = await tx(admin, (q) => hot.inHouseGuests(q, admin, co));
    assert.deepEqual(ih.map((g: any) => g.room_no), ['101', '102', '201']);
    await fails(tx(admin, (q) => pos.sell(q, admin, sh.id, { lines: [{ productId: water, qty: 2 }], cash: 5, reservationId: res.A.id })), /paid at check-out/);
    const sale = await tx(admin, (q) => pos.sell(q, admin, sh.id, { lines: [{ productId: water, qty: 2 }], reservationId: res.A.id }));
    assert.equal(Number(sale.charged), 4.2); assert.equal(sale.room_no, '101'); assert.equal(sale.guest_name, 'Sara Ali');
    await fails(tx(admin, (q) => pos.refund(q, admin, sale.id, { lines: [{ saleLineId: sale.lines[0].id, qty: 1 }], method: 'cash', reason: 'x' })), /folio/);
    const z = await tx(admin, (q) => pos.closeShift(q, admin, sh.id, { countedCash: 0 }));
    assert.equal(z.chargedToRooms, 4.2); assert.equal(z.difference, 0);
    const a = await get('A');
    assert.equal(a.restaurant[0].amount, 4.2);
  });

  it('earns the night in the night audit, and will not close the day with a guest due out', async () => {
    const n = await tx(admin, (q) => hot.nightAudit(q, admin, h.id));
    assert.equal(n.roomsSold, 3); assert.equal(n.roomRevenue, 1800); assert.equal(n.nextDate, '2026-04-02');
    assert.equal(n.occupancyPct, 100); assert.equal(n.adr, 600);
    assert.equal(await balance(['4050']), -1800);
    assert.equal(await balance(['4045']), -180);
    assert.equal(await balance(['2330']), -(35 + 35 + 56 + 45));
    assert.equal(await balance(['1106']), 1800 + 180 + 126 + 45 + 40);
    await fails(tx(admin, (q) => hot.nightAudit(q, admin, h.id)), /due to leave are still in house \(\d+ John Smith\)/);
  });

  it('checks a guest out paying in full; the room needs cleaning before the next guest', async () => {
    await fails(tx(admin, (q) => hot.checkOut(q, admin, res.B.id, { card: 700 })), /629\.25 is due; 700\.00 is more/);
    await fails(tx(admin, (q) => hot.checkOut(q, admin, res.B.id, { card: 600 })), /629\.25 is due; 600\.00 was paid/);
    const b = await tx(admin, (q) => hot.checkOut(q, admin, res.B.id, { card: 629.25 }));
    assert.equal(b.reservation.status, 'checked_out'); assert.equal(b.balance, 0);
    const i = await tx(admin, (q) => one(q, 'SELECT gross_total, tax_total FROM fin.invoices WHERE id = $1', [b.invoice.id]));
    assert.equal(Number(i.gross_total), 629.25); assert.equal(Number(i.tax_total), 29.25);
    assert.equal(await tx(admin, (q) => docs.outstanding(q, b.invoice.id)), 0);
    await fails(tx(admin, (q) => hot.checkIn(q, admin, res.E.id)), /no clean room/);
    await tx(admin, (q) => hot.setHousekeeping(q, admin, rooms['102'], { status: 'clean' }));
    assert.equal((await tx(admin, (q) => hot.checkIn(q, admin, res.E.id))).room.no, '102');
    const fd = await tx(admin, (q) => hot.frontDesk(q, admin, h.id));
    assert.equal(fd.summary.occupied, 3); assert.equal(fd.inHouse.length, 3);
  });

  it('charges a no-show from the deposit and pays back the rest; cancels a booking with a fee', async () => {
    await book('F', { guestName: 'No Show', roomTypeId: dlx.id, arrival: '2026-04-03', departure: '2026-04-04' });
    await tx(admin, (q) => hot.takePayment(q, admin, res.F.id, { amount: 700, method: 'cash' }));
    await book('G', { guestName: 'Changed Plans', roomTypeId: ste.id, arrival: '2026-04-10', departure: '2026-04-12' });
    await tx(admin, (q) => hot.takePayment(q, admin, res.G.id, { amount: 200, method: 'card' }));
    const g = await tx(admin, (q) => hot.cancelReservation(q, admin, res.G.id, { reason: 'Inside 48 hours', fee: 100 }));
    assert.equal(g.reservation.status, 'cancelled');
    assert.deepEqual(g.payments.map((p: any) => [p.kind, p.method, Number(p.amount)]), [['deposit', 'card', 200], ['refund', 'card', 95]]);
    const dep = g.payments.find((p: any) => p.kind === 'deposit');
    assert.equal(await tx(admin, (q) => docs.unallocated(q, dep.payment_id)), 0);
    // Night of 04-02: A, D, E in house.
    const n2 = await tx(admin, (q) => hot.nightAudit(q, admin, h.id));
    assert.equal(n2.roomsSold, 3); assert.equal(n2.roomRevenue, 1800);
  });

  it('checks out the guests due on the 3rd: a deposit used, a restaurant bill paid, a company billed on account', async () => {
    const a0 = await get('A');
    // Two nights 1,258.50, minibar 42.00, the pool bar 4.20, less the 300 deposit.
    assert.equal(a0.charged, 1304.7); assert.equal(a0.paid, 300);
    const a = await tx(admin, (q) => hot.checkOut(q, admin, res.A.id, { cash: 1004.7 }));
    assert.equal(a.balance, 0);
    assert.equal(await tx(admin, (q) => docs.outstanding(q, a.restaurant[0].invoice_id)), 0);
    assert.equal(a.invoice.no.length > 0, true);
    const lines = await tx(admin, (q) => many(q, 'SELECT description, net_amount::float AS net FROM fin.invoice_lines WHERE invoice_id = $1 ORDER BY line_no', [a.invoice.id]));
    assert.deepEqual(lines.map((l: any) => [l.description, l.net]), [['Minibar', 40], ['Room, 2 nights', 1000], ['Service charge', 100], ['Municipality fee', 70], ['Tourism fee', 30]]);
    await fails(tx(admin, (q) => hot.checkOut(q, admin, res.D.id, {})), /leave it on Gulf Petroleum LLC's account/);
    const d = await tx(admin, (q) => hot.checkOut(q, admin, res.D.id, { leaveOnAccount: true }));
    assert.equal(d.onAccount, 1995.6); assert.equal(d.balance, 0);
    assert.equal(await tx(admin, (q) => docs.outstanding(q, d.invoice.id)), 1995.6);
    const e = await tx(admin, (q) => hot.checkOut(q, admin, res.E.id, { cash: 629.25 }));
    assert.equal(e.balance, 0);
    // The night audit of the 3rd: nobody in house, F did not come.
    const n3 = await tx(admin, (q) => hot.nightAudit(q, admin, h.id));
    assert.equal(n3.roomsSold, 0); assert.equal(n3.noShows, 1);
    const f = await get('F');
    assert.equal(f.reservation.status, 'no_show');
    // One night at the weekend rate, 600 + 5% = 630, from the 700 deposit; 70 paid back in cash.
    assert.deepEqual(f.payments.map((p: any) => [p.kind, Number(p.amount)]), [['deposit', 700], ['refund', 70]]);
    assert.equal(f.invoice.gross_total !== undefined && Number(f.invoice.gross_total), 630);
  });

  it('reports occupancy, ADR and RevPAR, and the books come back to nil on unbilled charges', async () => {
    const rep = await tx(admin, (q) => hot.hotelReport(q, admin, h.id, { from: '2026-04-01', to: '2026-04-03' }));
    assert.equal(rep.totals.roomsSold, 6); assert.equal(rep.totals.roomsAvailable, 9);
    assert.equal(rep.totals.roomRevenue, 3600); assert.equal(rep.totals.adr, 600); assert.equal(rep.totals.revpar, 400);
    assert.equal(rep.totals.restaurantCharged, 4);
    assert.equal(r2(await balance(['1106'])), 0);
    assert.equal(await balance(['4050']), -3600);
    assert.equal(r2(await balance(['4055'])), -(40 + 100 + 600));
    // Cash: A's 1,004.70 + E's 629.25 + F's 700 deposit - 70 refund.
    assert.equal(r2(await balance(['1000'])), r2(1004.7 + 629.25 + 700 - 70));
    // Card: A's 300 + B's 629.25 + G's 200 - 95 refund.
    assert.equal(r2(await balance(['1046'])), r2(300 + 629.25 + 200 - 95));
    // Only the company's bill is still owed.
    const ar = await tx(admin, (q) => one(q, `SELECT coalesce(sum(l.debit - l.credit), 0)::float AS b FROM fin.journal_lines l JOIN fin.accounts a ON a.id = l.account_id
      WHERE a.company_id = $1 AND a.code = '1100'`, [co]));
    assert.equal(r2(ar.b), 1995.6);
    const tb = await tx(admin, (q) => one(q, `SELECT sum(l.debit)::float AS d, sum(l.credit)::float AS c FROM fin.journal_lines l JOIN fin.journals j ON j.id = l.journal_id
      JOIN fin.accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND j.status = 'posted'`, [co]));
    assert.equal(r2(tb.d), r2(tb.c));
    const aging = await tx(admin, (q) => one(q, `SELECT count(*)::int AS n FROM fin.payments WHERE company_id = $1 AND kind = 'receipt' AND amount - cleared - coalesce((SELECT sum(amount) FROM fin.allocations WHERE payment_id = fin.payments.id), 0) > 0.001`, [co]));
    assert.equal(aging.n, 0);
  });
});

describe('Phase 6k over HTTP', () => {
  it('serves the front desk and refuses people without hotel permission', async () => {
    const app = buildServer({ db: t.db, platformAdminKey: 'k' });
    const login = async (email: string) => (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant: s.code, email, password: PASSWORD } })).json().token;
    const hd = { authorization: `Bearer ${await login(`admin@${s.code}.test`)}` };
    const fd = await app.inject({ method: 'GET', url: `/v1/hot/hotels/${h.id}/front-desk`, headers: hd });
    assert.equal(fd.statusCode, 200); assert.equal(fd.json().date, '2026-04-04');
    const bk = await app.inject({ method: 'POST', url: `/v1/hot/hotels/${h.id}/reservations`, headers: hd, payload: { guestName: 'Web Guest', roomTypeId: dlx.id, arrival: '2026-04-04', departure: '2026-04-06' } });
    assert.equal(bk.statusCode, 201); assert.equal(bk.json().estimate.total, 752.1 + 629.25);
    const bad = await app.inject({ method: 'POST', url: `/v1/hot/hotels/${h.id}/reservations`, headers: hd, payload: { guestName: 'x', roomTypeId: dlx.id, arrival: '4/4/2026', departure: '2026-04-06' } });
    assert.equal(bad.statusCode, 400);
    await giveRole(t.db, s, s.people.accountant.userId, 'BOOKS_ONLY', { 'fin.invoice.post': {} }, co);
    const other = { authorization: `Bearer ${await login(`accountant@${s.code}.test`)}` };
    assert.equal((await app.inject({ method: 'GET', url: `/v1/hot/hotels/${h.id}/front-desk`, headers: other })).statusCode, 403);
    await app.close();
  });
});
