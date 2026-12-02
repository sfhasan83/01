import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { many, one, type Ctx } from '../src/core/db.ts';
import * as setup from '../src/fin/setup.ts';
import * as docs from '../src/fin/documents.ts';
import * as mdm from '../src/mdm/service.ts';
import * as inv from '../src/inv/service.ts';
import * as pos from '../src/pos/service.ts';
import { buildServer } from '../src/api/server.ts';
import { createTestDb, giveRole, PASSWORD, seedOrg, type Seed, type TestDb } from './helpers.ts';

/**
 * Phase 6j: retail point of sale and restaurants. A shop till taking cash and
 * card with change, refunds back to cash and to the card, a cash-up that comes
 * out short; then a restaurant where orders go to the kitchen (using up the
 * recipe's ingredients), a made dish is voided as wastage and the bill is settled
 * with a service charge. Each step is checked against the ledger, stock and VAT.
 */

let t: TestDb;
let s: Seed;
let admin: Ctx;
let co: string, walkIn: string, shopWh: string, kitchenWh: string;
const items: Record<string, string> = {};
const tx = <T>(ctx: Ctx, fn: (tx: any) => Promise<T>) => t.db.withTenant(ctx, fn);
const balance = (codes: string[]) => tx(admin, async (q) =>
  Number((await one(q, `SELECT coalesce(sum(l.debit - l.credit), 0) AS b FROM fin.journal_lines l
     JOIN fin.journals j ON j.id = l.journal_id AND j.status = 'posted' JOIN fin.accounts a ON a.id = l.account_id
    WHERE a.company_id = $1 AND a.code = ANY($2)`, [co, codes])).b));
const onHand = (wh: string, code: string) => tx(admin, async (q) => Number((await one(q, 'SELECT qty FROM inv.stock WHERE warehouse_id = $1 AND item_id = $2', [wh, items[code]]))?.qty ?? 0));
const fails = async (p: Promise<unknown>, re_: RegExp) => { await assert.rejects(p, (e: any) => { assert.match(e.message, re_); return true; }); };
const r2 = (n: number) => Math.round(n * 100) / 100;

before(async () => {
  t = await createTestDb();
  s = await seedOrg(t.db);
  admin = s.adminCtx;
  co = s.units.uae;
  await tx(admin, async (q) => {
    await setup.setupCompany(q, admin, { unitId: co, legalName: 'Acme UAE LLC', openFrom: '2026-01-01' });
    await mdm.createUom(q, admin, { code: 'EA', name: 'Each' });
    await mdm.createUom(q, admin, { code: 'KG', name: 'Kilogram' });
    for (const [code, name, type, uom] of [['WATER', 'Water 500ml', 'stock', 'EA'], ['CHIPS', 'Potato chips', 'stock', 'EA'], ['BUN', 'Burger bun', 'stock', 'EA'],
      ['PATTY', 'Beef patty', 'stock', 'EA'], ['BEANS', 'Coffee beans', 'stock', 'KG'], ['BURGER', 'Beef burger', 'non_stock', 'EA'], ['LATTE', 'Latte', 'non_stock', 'EA']]) {
      items[code] = (await mdm.createItem(q, admin, { code, name, itemType: type as any, baseUom: uom })).id;
    }
    shopWh = (await inv.createWarehouse(q, admin, { companyId: co, code: 'SHOP', name: 'Shop floor' })).id;
    kitchenWh = (await inv.createWarehouse(q, admin, { companyId: co, code: 'KITCHEN', name: 'Kitchen store' })).id;
    await inv.openingStock(q, admin, { companyId: co, warehouseId: shopWh, date: '2026-01-01',
      lines: [{ itemId: items.WATER, qty: 100, unitCost: 1 }, { itemId: items.CHIPS, qty: 50, unitCost: 2 }] });
    await inv.openingStock(q, admin, { companyId: co, warehouseId: kitchenWh, date: '2026-01-01',
      lines: [{ itemId: items.BUN, qty: 20, unitCost: 1 }, { itemId: items.PATTY, qty: 20, unitCost: 4 }, { itemId: items.BEANS, qty: 2, unitCost: 100 }, { itemId: items.WATER, qty: 10, unitCost: 1 }] });
    walkIn = (await one(q, `INSERT INTO mdm.parties (tenant_id, code, name, normalized_name, is_customer, country_code, currency_code, owner_unit_id, status)
        VALUES (app.tenant(), 'WALKIN', 'Walk-in customer', 'walk-in customer', true, 'AE', 'AED', $1, 'active') RETURNING id`, [co])).id;
  });
});
after(async () => { await t.drop(); });

describe('Phase 6j retail: till, change, refunds and the cash-up', () => {
  let reg: any, shift: any, water: any, chips: any, sale1: any, sale2: any;
  it('sets up a register with its products', async () => {
    reg = await tx(admin, (q) => pos.createRegister(q, admin, { companyId: co, code: 'TILL-1', name: 'Front till', kind: 'retail', warehouseId: shopWh, customerId: walkIn }));
    assert.equal(reg.kind, 'retail');
    const acc = await tx(admin, (q) => one(q, 'SELECT code FROM fin.accounts WHERE id = $1', [reg.card_account_id]));
    assert.equal(acc.code, '1046');
    await fails(tx(admin, (q) => pos.createRegister(q, admin, { companyId: co, code: 'TILL-1', name: 'x', kind: 'retail', warehouseId: shopWh, customerId: walkIn })), /already exists/);
    await fails(tx(admin, (q) => pos.createRegister(q, admin, { companyId: co, code: 'TILL-2', name: 'x', kind: 'retail', warehouseId: shopWh, customerId: walkIn, cashAccount: '4200' })), /not a cash/);
    water = await tx(admin, (q) => pos.saveProduct(q, admin, co, { itemId: items.WATER, kind: 'goods', category: 'Drinks', price: 2.1, taxCode: 'SR' }));
    chips = await tx(admin, (q) => pos.saveProduct(q, admin, co, { itemId: items.CHIPS, kind: 'goods', category: 'Snacks', price: 5.25, taxCode: 'SR' }));
    await fails(tx(admin, (q) => pos.saveProduct(q, admin, co, { itemId: items.BURGER, kind: 'goods', price: 30, taxCode: 'SR' })), /not a stock item/);
    const list = await tx(admin, (q) => pos.listProducts(q, admin, co, { registerId: reg.id }));
    assert.equal(list.find((p: any) => p.id === water.id).on_hand, 100);
  });

  it('sells for cash with change and by card, using up stock at cost', async () => {
    await fails(tx(admin, (q) => pos.sell(q, admin, '00000000-0000-0000-0000-000000000000', { lines: [{ productId: water.id, qty: 1 }], cash: 5 })), /shift/);
    shift = await tx(admin, (q) => pos.openShift(q, admin, reg.id, { openingFloat: 200, date: '2026-03-10' }));
    await fails(tx(admin, (q) => pos.openShift(q, admin, reg.id, { openingFloat: 0 })), /already open/);
    sale1 = await tx(admin, (q) => pos.sell(q, admin, shift.id, { lines: [{ productId: water.id, qty: 3 }, { productId: chips.id, qty: 2 }], cash: 20 }));
    assert.equal(Number(sale1.gross), 16.8); assert.equal(Number(sale1.tax), 0.8);
    assert.equal(Number(sale1.change), 3.2); assert.equal(Number(sale1.cash), 16.8);
    assert.equal(Number(sale1.cost), 7);
    assert.equal(sale1.seller, 'Acme UAE LLC');
    assert.equal(sale1.taxes[0].code, 'SR');
    assert.equal(await onHand(shopWh, 'WATER'), 97);
    await fails(tx(admin, (q) => pos.sell(q, admin, shift.id, { lines: [{ productId: chips.id, qty: 1 }], cash: 5 })), /5\.25 is due/);
    await fails(tx(admin, (q) => pos.sell(q, admin, shift.id, { lines: [{ productId: chips.id, qty: 1 }], card: 6 })), /more than/);
    await fails(tx(admin, (q) => pos.sell(q, admin, shift.id, { lines: [{ productId: chips.id, qty: 60 }], card: 315 })), /not enough CHIPS/);
    sale2 = await tx(admin, (q) => pos.sell(q, admin, shift.id, { lines: [{ productId: chips.id, qty: 2 }], card: 10.5 }));
    assert.equal(Number(sale2.card), 10.5);
    const invc = await tx(admin, (q) => one(q, 'SELECT status, kind FROM fin.invoices WHERE id = $1', [sale1.invoice_id]));
    assert.equal(invc.kind, 'sales_invoice');
    assert.equal(await tx(admin, (q) => docs.outstanding(q, sale1.invoice_id)), 0);
    assert.equal(await balance(['4200']), -26);          // 16.00 + 10.00 net
    assert.equal(await balance(['5050']), 11);           // 3 + 4 + 4
    assert.equal(await balance(['1046']), 10.5);
  });

  it('refunds to cash and to the card; goods go back to stock', async () => {
    const wl = sale1.lines.find((l: any) => l.product_id === water.id);
    await fails(tx(admin, (q) => pos.refund(q, admin, sale1.id, { lines: [{ saleLineId: wl.id, qty: 1 }], method: 'cash', reason: ' ' })), /reason/);
    await fails(tx(admin, (q) => pos.refund(q, admin, sale1.id, { lines: [{ saleLineId: wl.id, qty: 4 }], method: 'cash', reason: 'x' })), /3 can still be refunded/);
    await fails(tx(admin, (q) => pos.refund(q, admin, sale1.id, { lines: [{ saleLineId: wl.id, qty: 1 }], method: 'card', reason: 'x' })), /not paid by card/);
    const rf = await tx(admin, (q) => pos.refund(q, admin, sale1.id, { lines: [{ saleLineId: wl.id, qty: 1 }], method: 'cash', reason: 'Damaged bottle' }));
    assert.equal(rf.kind, 'refund'); assert.equal(Number(rf.gross), 2.1); assert.equal(Number(rf.cash), 2.1);
    assert.equal(rf.refund_no, sale1.invoice_no);
    assert.equal(await onHand(shopWh, 'WATER'), 98);
    await fails(tx(admin, (q) => pos.refund(q, admin, sale1.id, { lines: [{ saleLineId: wl.id, qty: 3 }], method: 'cash', reason: 'x' })), /2 can still be refunded/);
    const cl = sale2.lines[0];
    const rc = await tx(admin, (q) => pos.refund(q, admin, sale2.id, { lines: [{ saleLineId: cl.id, qty: 1 }], method: 'card', reason: 'Changed mind' }));
    assert.equal(Number(rc.card), 5.25);
    assert.equal(await balance(['1046']), 5.25);
    assert.equal(await balance(['4200']), -19);
    assert.equal(await balance(['5050']), 8);
    // The credit notes are paid back in full, so the walk-in customer owes nothing.
    const cn = await tx(admin, (q) => one(q, 'SELECT id FROM fin.invoices WHERE id = $1', [rc.invoice_id]));
    assert.equal(await tx(admin, (q) => docs.outstanding(q, cn.id)), 0);
    const ar = await tx(admin, (q) => one(q, `SELECT coalesce(sum(l.debit - l.credit), 0)::float AS b FROM fin.journal_lines l JOIN fin.journals j ON j.id = l.journal_id
      JOIN fin.accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND a.code = '1100' AND l.party_id = $2`, [co, walkIn]));
    assert.equal(r2(ar.b), 0);
  });

  it('closes the shift with the Z report and posts the shortfall', async () => {
    const x = await tx(admin, (q) => pos.shiftReport(q, admin, shift.id));
    assert.equal(x.sales, 2); assert.equal(x.refunds, 2);
    assert.equal(x.netTakings, 19.95);                   // 16.80 + 10.50 - 2.10 - 5.25
    assert.equal(x.cash, 14.7); assert.equal(x.card, 5.25);
    assert.equal(x.expectedCash, 214.7);
    assert.equal(x.tax, 0.95);
    const cashBefore = await balance(['1000']);
    const z = await tx(admin, (q) => pos.closeShift(q, admin, shift.id, { countedCash: 214 }));
    assert.equal(z.shift.status, 'closed'); assert.equal(z.difference, -0.7); assert.equal(z.countedCash, 214);
    assert.equal(await balance(['5910']), 0.7);
    assert.equal(r2((await balance(['1000'])) - cashBefore), -0.7);
    await fails(tx(admin, (q) => pos.sell(q, admin, shift.id, { lines: [{ productId: water.id, qty: 1 }], cash: 5 })), /closed/);
    const sum = await tx(admin, (q) => pos.salesSummary(q, admin, co, { from: '2026-03-01', to: '2026-03-31' }));
    assert.equal(sum.days[0].takings, 19.95); assert.equal(sum.days[0].margin, 19 - 8);
  });

  it('shows the takings in the VAT return', async () => {
    const vat = await tx(admin, (q) => one(q, `SELECT coalesce(sum(l.credit - l.debit), 0)::float AS t FROM fin.journal_lines l JOIN fin.journals j ON j.id = l.journal_id
      JOIN fin.accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND j.type IN ('sales_invoice','sales_credit') AND l.tax_code_id IS NOT NULL AND a.type = 'liability'`, [co]));
    assert.equal(r2(vat.t), 0.95);
  });
});

describe('Phase 6j restaurant: orders, kitchen, wastage and service charge', () => {
  let reg: any, shift: any, burger: any, latte: any, water: any, t1: any, t2: any, order: any;
  it('sets up the restaurant, its tables and a menu with recipes', async () => {
    await fails(tx(admin, (q) => pos.createRegister(q, admin, { companyId: co, code: 'REST', name: 'Restaurant', kind: 'restaurant', warehouseId: kitchenWh, customerId: walkIn, serviceChargePct: 10 })), /tax code of the service charge/);
    reg = await tx(admin, (q) => pos.createRegister(q, admin, { companyId: co, code: 'REST', name: 'Restaurant', kind: 'restaurant', warehouseId: kitchenWh, customerId: walkIn,
      serviceChargePct: 10, serviceTaxCode: 'SR' }));
    t1 = await tx(admin, (q) => pos.addTable(q, admin, reg.id, { code: 'T1', seats: 4 }));
    t2 = await tx(admin, (q) => pos.addTable(q, admin, reg.id, { code: 'T2', area: 'Terrace', seats: 2 }));
    await fails(tx(admin, (q) => pos.addTable(q, admin, reg.id, { code: 'T1' })), /already exists/);
    await fails(tx(admin, (q) => pos.saveProduct(q, admin, co, { itemId: items.BURGER, kind: 'menu', price: 31.5, taxCode: 'SR' })), /recipe/);
    burger = await tx(admin, (q) => pos.saveProduct(q, admin, co, { itemId: items.BURGER, kind: 'menu', category: 'Mains', price: 31.5, taxCode: 'SR',
      recipe: [{ ingredientId: items.BUN, qty: 1 }, { ingredientId: items.PATTY, qty: 1 }] }));
    latte = await tx(admin, (q) => pos.saveProduct(q, admin, co, { itemId: items.LATTE, kind: 'menu', category: 'Drinks', price: 15.75, taxCode: 'SR', recipe: [{ ingredientId: items.BEANS, qty: 0.02 }] }));
    water = (await tx(admin, (q) => pos.listProducts(q, admin, co))).find((p: any) => p.item_id === items.WATER);
    const menu = await tx(admin, (q) => pos.listProducts(q, admin, co, { registerId: reg.id }));
    const b = menu.find((p: any) => p.id === burger.id);
    assert.equal(b.portion_cost, 5); assert.equal(b.portions_in_stock, 20);
    assert.equal(menu.find((p: any) => p.id === latte.id).portions_in_stock, 100);
  });

  it('takes an order to the kitchen: the recipe uses up stock then', async () => {
    shift = await tx(admin, (q) => pos.openShift(q, admin, reg.id, { openingFloat: 100, date: '2026-03-11' }));
    order = await tx(admin, (q) => pos.openOrder(q, admin, reg.id, { tableId: t1.id, covers: 2 }));
    await fails(tx(admin, (q) => pos.openOrder(q, admin, reg.id, { tableId: t1.id })), /already has an open order/);
    let o = await tx(admin, (q) => pos.addToOrder(q, admin, order.id, [{ productId: burger.id, qty: 2, note: 'no onions' }, { productId: latte.id, qty: 2 }, { productId: water.id, qty: 1 }]));
    assert.equal(o.items, 2 * 31.5 + 2 * 15.75 + 2.1);
    const cogs0 = await balance(['5050']);
    o = await tx(admin, (q) => pos.sendToKitchen(q, admin, order.id));
    assert.ok(o.lines.every((l: any) => l.status === 'sent'));
    assert.equal(await onHand(kitchenWh, 'PATTY'), 18);
    assert.equal(await onHand(kitchenWh, 'BEANS'), 1.96);
    assert.equal(await onHand(kitchenWh, 'WATER'), 9);
    assert.equal(r2((await balance(['5050'])) - cogs0), 10 + 4 + 1);
    await fails(tx(admin, (q) => pos.sendToKitchen(q, admin, order.id)), /nothing new/);
    const queue = await tx(admin, (q) => pos.kitchenQueue(q, admin, reg.id));
    assert.equal(queue.length, 3); assert.equal(queue[0].table_code, 'T1');
    const bl = o.lines.find((l: any) => l.product_id === burger.id);
    await tx(admin, (q) => pos.markReady(q, admin, bl.id));
    assert.equal((await tx(admin, (q) => pos.kitchenQueue(q, admin, reg.id))).length, 2);
    o = await tx(admin, (q) => pos.moveOrder(q, admin, order.id, { tableId: t2.id }));
    assert.equal(o.table_code, 'T2');
    const fl = await tx(admin, (q) => pos.floor(q, admin, reg.id));
    assert.equal(fl.tables.find((x: any) => x.code === 'T2').order.no, order.no);
    assert.equal(fl.tables.find((x: any) => x.code === 'T1').order, null);
  });

  it('voids a dish that was made as wastage; an unsent one simply comes off', async () => {
    let o = await tx(admin, (q) => pos.getOrder(q, admin, order.id));
    const ll = o.lines.find((l: any) => l.product_id === latte.id);
    const clerk = s.ctxOf(s.people.salesRep.userId);
    await giveRole(t.db, s, s.people.salesRep.userId, 'CASHIER', { 'pos.sell': {} }, co);
    await fails(tx(clerk, (q) => pos.voidLine(q, clerk, ll.id, { reason: 'spilt' })), /pos\.refund/);
    await fails(tx(admin, (q) => pos.voidLine(q, admin, ll.id, {})), /reason/);
    await tx(admin, (q) => pos.voidLine(q, admin, ll.id, { reason: 'Spilt at the table' }));
    assert.equal(await balance(['5070']), 4);            // the two lattes' beans
    o = await tx(admin, (q) => pos.addToOrder(q, clerk, order.id, [{ productId: latte.id, qty: 1 }, { productId: water.id, qty: 1 }]));
    const extra = o.lines.find((l: any) => l.status === 'new' && l.product_id === water.id);
    await tx(clerk, (q) => pos.voidLine(q, clerk, extra.id, {}));
    o = await tx(admin, (q) => pos.getOrder(q, admin, order.id));
    assert.equal(o.items, 63 + 15.75 + 2.1);
    assert.equal(o.serviceCharge, 8.09); assert.equal(o.total, 88.94);
    const z = await fails(tx(admin, (q) => pos.closeShift(q, admin, shift.id, { countedCash: 100 })), /still open/);
    void z;
  });

  it('settles the bill with the service charge; the late latte is made from stock then', async () => {
    const sc0 = await balance(['4045']), fb0 = await balance(['4040']);
    await fails(tx(admin, (q) => pos.settleOrder(q, admin, order.id, { cash: 50 })), /88\.94 is due/);
    const rc = await tx(admin, (q) => pos.settleOrder(q, admin, order.id, { cash: 40, card: 48.94 }));
    assert.equal(Number(rc.gross), 88.94); assert.equal(Number(rc.change), 0);
    assert.equal(rc.lines.at(-1).description, 'Service charge 10%');
    assert.ok(rc.lines.some((l: any) => /no onions/.test(l.description)));
    assert.equal(await onHand(kitchenWh, 'BEANS'), 1.94);
    assert.equal(r2(sc0 - (await balance(['4045']))), r2(8.09 / 1.05));
    assert.equal(r2(fb0 - (await balance(['4040']))), r2((63 + 15.75) / 1.05));
    const o = await tx(admin, (q) => pos.getOrder(q, admin, order.id));
    assert.equal(o.status, 'paid');
    assert.equal((await tx(admin, (q) => pos.kitchenQueue(q, admin, reg.id))).length, 0);   // served and paid: off the kitchen screen
    await fails(tx(admin, (q) => pos.addToOrder(q, admin, order.id, [{ productId: water.id, qty: 1 }])), /paid/);
    // A take-away order is cancelled before anything is sent.
    const ta = await tx(admin, (q) => pos.openOrder(q, admin, reg.id, {}));
    await tx(admin, (q) => pos.addToOrder(q, admin, ta.id, [{ productId: burger.id, qty: 1 }]));
    assert.equal((await tx(admin, (q) => pos.cancelOrder(q, admin, ta.id))).status, 'cancelled');
    const z = await tx(admin, (q) => pos.closeShift(q, admin, shift.id, { countedCash: 140 }));
    assert.equal(z.difference, 0); assert.equal(z.cash, 40); assert.equal(z.card, 48.94);
    assert.equal(z.voids.count, 1); assert.equal(z.voids.cost, 4);
    assert.ok(z.byCategory.some((c: any) => c.category === 'Service charge'));
  });

  it('keeps the books balanced', async () => {
    const tb = await tx(admin, (q) => one(q, `SELECT coalesce(sum(l.debit), 0)::float AS d, coalesce(sum(l.credit), 0)::float AS c FROM fin.journal_lines l JOIN fin.journals j ON j.id = l.journal_id
      JOIN fin.accounts a ON a.id = l.account_id WHERE a.company_id = $1 AND j.status = 'posted'`, [co]));
    assert.equal(r2(tb.d), r2(tb.c));
    // Stock and the inventory account agree.
    const stock = await tx(admin, (q) => one(q, `SELECT coalesce(sum(s.value), 0)::float AS v FROM inv.stock s JOIN inv.warehouses w ON w.id = s.warehouse_id WHERE w.company_id = $1`, [co]));
    assert.equal(r2(await balance(['1300'])), r2(stock.v));
    const pj = await tx(admin, (q) => many(q, `SELECT no FROM fin.journals WHERE company_id = $1 AND type = 'pos' ORDER BY no`, [co]));
    assert.ok(pj.length > 0 && pj.every((j: any) => j.no.startsWith('POS')));
  });
});

describe('Phase 6j over HTTP', () => {
  it('serves the till and refuses people without point of sale permission', async () => {
    const app = buildServer({ db: t.db, platformAdminKey: 'k' });
    const login = async (email: string) => (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant: s.code, email, password: PASSWORD } })).json().token;
    const tok = await login(`admin@${s.code}.test`);
    const h = { authorization: `Bearer ${tok}` };
    const regs = await app.inject({ method: 'GET', url: `/v1/pos/companies/${co}/registers`, headers: h });
    assert.equal(regs.statusCode, 200);
    const till = regs.json().find((r: any) => r.code === 'TILL-1');
    const sh = await app.inject({ method: 'POST', url: `/v1/pos/registers/${till.id}/shifts`, headers: h, payload: { openingFloat: 50, date: '2026-03-12' } });
    assert.equal(sh.statusCode, 201);
    const prods = (await app.inject({ method: 'GET', url: `/v1/pos/companies/${co}/products?register=${till.id}`, headers: h })).json();
    const w = prods.find((p: any) => p.code === 'WATER');
    const sale = await app.inject({ method: 'POST', url: `/v1/pos/shifts/${sh.json().id}/sales`, headers: h, payload: { lines: [{ productId: w.id, qty: 2 }], cash: 5 } });
    assert.equal(sale.statusCode, 201);
    assert.equal(Number(sale.json().change), 0.8);
    const bad = await app.inject({ method: 'POST', url: `/v1/pos/shifts/${sh.json().id}/sales`, headers: h, payload: { lines: [] } });
    assert.equal(bad.statusCode, 400);
    const close = await app.inject({ method: 'POST', url: `/v1/pos/shifts/${sh.json().id}/close`, headers: h, payload: { countedCash: 54.2 } });
    assert.equal(close.statusCode, 200);
    assert.equal(close.json().difference, 0);
    await giveRole(t.db, s, s.people.accountant.userId, 'BOOKS_ONLY', { 'fin.invoice.post': {} }, co);
    const other = await login(`accountant@${s.code}.test`);
    assert.equal((await app.inject({ method: 'GET', url: `/v1/pos/companies/${co}/registers`, headers: { authorization: `Bearer ${other}` } })).statusCode, 403);
    await app.close();
  });
});
