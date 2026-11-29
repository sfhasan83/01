import { ConflictError, NotFoundError, ValidationError } from '../core/errors.ts';
import { many, one, type Ctx, type Tx } from '../core/db.ts';
import { authorize } from '../iam/authz.ts';
import { company, post, resolveAccount, roundMoney } from '../fin/ledger.ts';
import { ensureRoleAccount } from '../fin/setup.ts';
import { createInvoice, postInvoice, recordPayment, refundCreditNote } from '../fin/documents.ts';
import { applyMove, issueCost, warehouse } from '../inv/service.ts';

/**
 * Point of sale for shops and restaurants. Every sale is a tax invoice to the
 * walk-in customer (or a named one), paid at once:
 *   invoice        Dr 1100 AR | Cr 4200 sales of goods or 4040 food and beverage (and 4045 service charge) | Cr output tax
 *   payment        Dr cash (what stays in the till: tendered less change) and Dr 1046 card clearing | Cr 1100 AR
 *   cost           Dr 5050 cost of goods sold | Cr 1300 inventory: goods as they are sold, a menu item's
 *                  ingredients by its recipe when the order goes to the kitchen (or when sold at the counter)
 * so VAT returns, e-invoicing, stock and the dashboards see the till like any other sale.
 * A refund is a credit note paid back in cash or to the card; goods go back to stock at their cost.
 * Prices are shelf prices with tax. The cash-up compares the cash counted with
 * the float and cash takings, and posts any difference to 5910 cash over / short.
 * Invoices and receipts are made in the name of the person who set up the
 * register (their finance roles apply); the cashier's own name is kept on the sale.
 */

const actingCtx = (r: any): Ctx => ({ tenantId: r.tenant_id, userId: r.acting_user_id });
const today = () => new Date().toISOString().slice(0, 10);
const iso = (d: Date | string) => (typeof d === 'string' ? d : d.toISOString().slice(0, 10));

async function register(tx: Tx, id: string) {
  const r = await one(tx, 'SELECT * FROM pos.registers WHERE id = $1', [id]);
  if (!r) throw new NotFoundError('register');
  return r;
}
async function taxRate(tx: Tx, companyId: string, code: string) {
  const c = await company(tx, companyId);
  const tc = await one(tx, 'SELECT rate, category FROM fin.tax_codes WHERE country_code = $1 AND code = $2 AND active', [c.country_code, code]);
  if (!tc) throw new ValidationError(`unknown tax code ${code}`);
  if (tc.category === 'reverse_charge') throw new ValidationError('reverse charge is for purchases');
  return Number(tc.rate);
}

// --- Set-up -------------------------------------------------------------------------------------
export interface RegisterInput {
  companyId: string; code: string; name: string; kind: 'retail' | 'restaurant'; warehouseId: string; customerId: string;
  cashAccount?: string; cardAccount?: string; serviceChargePct?: number; serviceTaxCode?: string;
}

export async function createRegister(tx: Tx, ctx: Ctx, input: RegisterInput) {
  await authorize(tx, ctx, 'pos.manage', { unitId: input.companyId });
  // The register's documents are made in this person's name, so they must be able to make them.
  await authorize(tx, ctx, 'fin.invoice.post', { unitId: input.companyId, attrs: { amount: 0, kind: 'sales_invoice' } });
  await authorize(tx, ctx, 'fin.payment.post', { unitId: input.companyId, attrs: { amount: 0, kind: 'receipt' } });
  await warehouse(tx, input.companyId, input.warehouseId);
  const cust = await one(tx, 'SELECT name, status, is_customer FROM mdm.parties WHERE id = $1', [input.customerId]);
  if (!cust?.is_customer || cust.status !== 'active') throw new ValidationError('the walk-in customer must be an active customer');
  const cash = await resolveAccount(tx, input.companyId, input.cashAccount || 'role:cash');
  if (input.cardAccount === undefined) await ensureRoleAccount(tx, input.companyId, 'card_clearing');
  const card = await resolveAccount(tx, input.companyId, input.cardAccount || 'role:card_clearing');
  for (const a of [cash, card]) if (a.type !== 'asset' || !a.code.startsWith('10')) throw new ValidationError(`${a.code} is not a cash, bank or card clearing account`);
  if (input.kind === 'restaurant' && (input.serviceChargePct ?? 0) > 0) {
    if (!input.serviceTaxCode) throw new ValidationError('give the tax code of the service charge');
    await taxRate(tx, input.companyId, input.serviceTaxCode);
  }
  if (await one(tx, 'SELECT 1 FROM pos.registers WHERE company_id = $1 AND code = $2', [input.companyId, input.code])) throw new ConflictError(`register ${input.code} already exists`);
  return one(tx, `INSERT INTO pos.registers (tenant_id, company_id, code, name, kind, warehouse_id, cash_account_id, card_account_id, customer_id, service_charge_pct, service_tax_code,
      acting_user_id, created_by) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11) RETURNING *`,
    [input.companyId, input.code, input.name, input.kind, input.warehouseId, cash.id, card.id, input.customerId, input.kind === 'restaurant' ? input.serviceChargePct ?? 0 : 0,
      input.kind === 'restaurant' ? input.serviceTaxCode ?? null : null, ctx.userId]);
}

export async function listRegisters(tx: Tx, ctx: Ctx, companyId: string) {
  await authorize(tx, ctx, 'pos.sell', { unitId: companyId });
  return many(tx, `SELECT r.*, w.code AS warehouse_code, c.name AS customer_name, ca.code AS cash_account, cd.code AS card_account,
      s.id AS shift_id, s.no AS shift_no, s.opened_at AS shift_opened_at, u.display_name AS shift_opened_by
    FROM pos.registers r JOIN inv.warehouses w ON w.id = r.warehouse_id JOIN mdm.parties c ON c.id = r.customer_id
    JOIN fin.accounts ca ON ca.id = r.cash_account_id JOIN fin.accounts cd ON cd.id = r.card_account_id
    LEFT JOIN pos.shifts s ON s.register_id = r.id AND s.status = 'open' LEFT JOIN iam.users u ON u.id = s.opened_by
    WHERE r.company_id = $1 ORDER BY r.code`, [companyId]);
}

export interface ProductInput { itemId: string; kind: 'goods' | 'menu'; category?: string; price: number; taxCode: string; active?: boolean; recipe?: Array<{ ingredientId: string; qty: number }> }

/** Put an item on sale (or change its price, tax or recipe). */
export async function saveProduct(tx: Tx, ctx: Ctx, companyId: string, input: ProductInput) {
  await authorize(tx, ctx, 'pos.manage', { unitId: companyId });
  const item = await one(tx, 'SELECT * FROM mdm.items WHERE id = $1', [input.itemId]);
  if (!item || item.status !== 'active') throw new ValidationError('the item must be an active item');
  if (input.kind === 'goods' && item.item_type !== 'stock') throw new ValidationError(`${item.code} is not a stock item: sell it as a menu item with a recipe, or make it a stock item`);
  if (input.kind === 'menu' && item.item_type === 'stock') throw new ValidationError(`${item.code} is a stock item: sell it as goods`);
  if (!(input.price >= 0)) throw new ValidationError('the price cannot be negative');
  await taxRate(tx, companyId, input.taxCode);
  if (input.kind === 'menu') {
    if (!input.recipe?.length) throw new ValidationError('a menu item needs its recipe (the ingredients of one portion)');
    for (const r of input.recipe) {
      const ing = await one(tx, 'SELECT code, item_type, status FROM mdm.items WHERE id = $1', [r.ingredientId]);
      if (!ing || ing.item_type !== 'stock' || ing.status !== 'active') throw new ValidationError('each ingredient must be an active stock item');
      if (!(r.qty > 0)) throw new ValidationError(`ingredient ${ing.code}: the quantity per portion must be positive`);
    }
  }
  const p = await one(tx, `INSERT INTO pos.products (tenant_id, company_id, item_id, kind, category, price, tax_code, active) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (tenant_id, company_id, item_id) DO UPDATE SET kind = EXCLUDED.kind, category = EXCLUDED.category, price = EXCLUDED.price, tax_code = EXCLUDED.tax_code, active = EXCLUDED.active
    RETURNING *`, [companyId, input.itemId, input.kind, input.category || 'General', input.price, input.taxCode, input.active ?? true]);
  await tx.query('DELETE FROM pos.recipe_lines WHERE product_id = $1', [p.id]);
  for (const r of input.kind === 'menu' ? input.recipe ?? [] : []) {
    await tx.query('INSERT INTO pos.recipe_lines (tenant_id, product_id, ingredient_id, qty) VALUES (app.tenant(), $1, $2, $3)', [p.id, r.ingredientId, r.qty]);
  }
  return p;
}

export async function listProducts(tx: Tx, ctx: Ctx, companyId: string, f: { registerId?: string } = {}) {
  await authorize(tx, ctx, 'pos.sell', { unitId: companyId });
  const wh = f.registerId ? (await register(tx, f.registerId)).warehouse_id : null;
  const rows = await many(tx, `SELECT p.*, i.code, i.name, i.barcode,
      (SELECT qty FROM inv.stock s WHERE s.item_id = p.item_id AND s.warehouse_id = $2)::float AS on_hand
    FROM pos.products p JOIN mdm.items i ON i.id = p.item_id WHERE p.company_id = $1 ORDER BY p.category, i.name`, [companyId, wh]);
  const recipes = await many(tx, `SELECT r.product_id, r.ingredient_id, r.qty::float, i.code, i.name,
      (SELECT CASE WHEN s.qty > 0 THEN s.value / s.qty END FROM inv.stock s WHERE s.item_id = r.ingredient_id AND s.warehouse_id = $2)::float AS unit_cost,
      (SELECT qty FROM inv.stock s WHERE s.item_id = r.ingredient_id AND s.warehouse_id = $2)::float AS on_hand
    FROM pos.recipe_lines r JOIN pos.products p ON p.id = r.product_id JOIN mdm.items i ON i.id = r.ingredient_id WHERE p.company_id = $1 ORDER BY i.code`, [companyId, wh]);
  return rows.map((p) => {
    const recipe = recipes.filter((r) => r.product_id === p.id);
    const portionCost = p.kind === 'menu' && recipe.every((r) => r.unit_cost !== null) ? roundMoney(recipe.reduce((s, r) => s + r.qty * r.unit_cost, 0)) : null;
    // How many portions the ingredients in stock make.
    const portions = p.kind === 'menu' && recipe.length ? Math.floor(Math.min(...recipe.map((r) => (r.on_hand ?? 0) / r.qty))) : null;
    return { ...p, recipe, portion_cost: portionCost, portions_in_stock: portions };
  });
}

export async function addTable(tx: Tx, ctx: Ctx, registerId: string, input: { code: string; area?: string; seats?: number }) {
  const r = await register(tx, registerId);
  await authorize(tx, ctx, 'pos.manage', { unitId: r.company_id });
  if (r.kind !== 'restaurant') throw new ValidationError('tables belong to a restaurant register');
  if (await one(tx, 'SELECT 1 FROM pos.tables WHERE register_id = $1 AND code = $2', [registerId, input.code])) throw new ConflictError(`table ${input.code} already exists`);
  return one(tx, 'INSERT INTO pos.tables (tenant_id, register_id, code, area, seats) VALUES (app.tenant(), $1, $2, $3, $4) RETURNING *', [registerId, input.code, input.area || 'Main', input.seats ?? 4]);
}

// --- Shifts ----------------------------------------------------------------------------------
export async function openShift(tx: Tx, ctx: Ctx, registerId: string, input: { openingFloat: number; date?: string }) {
  const r = await register(tx, registerId);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  if (!r.active) throw new ConflictError('the register is not in use');
  if (await one(tx, `SELECT 1 FROM pos.shifts WHERE register_id = $1 AND status = 'open'`, [registerId])) throw new ConflictError('a shift is already open on this register');
  const no = Number((await one(tx, 'SELECT coalesce(max(no), 0) + 1 AS n FROM pos.shifts WHERE register_id = $1', [registerId])).n);
  return one(tx, `INSERT INTO pos.shifts (tenant_id, register_id, no, date, opening_float, opened_by) VALUES (app.tenant(), $1, $2, $3, $4, $5) RETURNING *`,
    [registerId, no, input.date ?? today(), roundMoney(input.openingFloat ?? 0), ctx.userId]);
}

async function openShiftOf(tx: Tx, shiftId: string) {
  const s = await one(tx, 'SELECT * FROM pos.shifts WHERE id = $1 FOR UPDATE', [shiftId]);
  if (!s) throw new NotFoundError('shift');
  if (s.status !== 'open') throw new ConflictError('the shift is closed');
  return s;
}

type Src = { type: string; id: string };
/** One query at a time: a transaction's connection cannot run two at once. */
async function sequential<T>(fns: Array<() => Promise<T>>) { const out: T[] = []; for (const f of fns) out.push(await f()); return out; }
/** What one line takes out of stock: the goods themselves, or a menu item's ingredients for its portions. */
async function components(tx: Tx, p: { id: string; kind: string; item_id: string }, qty: number) {
  if (p.kind === 'goods') return [{ itemId: p.item_id, qty }];
  return (await many(tx, 'SELECT ingredient_id, qty FROM pos.recipe_lines WHERE product_id = $1', [p.id]))
    .map((g) => ({ itemId: g.ingredient_id as string, qty: Math.round(Number(g.qty) * qty * 10000) / 10000 }));
}
/**
 * Take what the lines need out of stock at the moving average cost, post the cost
 * (Dr cost of sales, Cr inventory) and record the moves against that journal.
 * Returns each line's cost.
 */
async function consume(tx: Tx, ctx: Ctx, r: any, date: string, source: Src, memo: string, parts: Array<Array<{ itemId: string; qty: number }>>) {
  const need = new Map<string, number>();
  for (const part of parts) for (const c of part) need.set(c.itemId, (need.get(c.itemId) ?? 0) + c.qty);
  const cost = new Map<string, number>();
  for (const [itemId, qty] of need) cost.set(itemId, await issueCost(tx, r.warehouse_id, itemId, qty));
  const total = roundMoney([...cost.values()].reduce((a, b) => a + b, 0));
  const j = total > 0 ? await post(tx, ctx, { companyId: r.company_id, type: 'pos', date, memo, source, lines: [{ account: 'role:cogs', debit: total }, { account: 'role:inventory', credit: total }] }) : null;
  for (const [itemId, qty] of need) {
    await applyMove(tx, ctx, { companyId: r.company_id, warehouseId: r.warehouse_id, itemId, date, kind: 'delivery', qty: -qty, value: -cost.get(itemId)!, source, journalId: j?.id ?? null, reason: memo });
  }
  return parts.map((part) => roundMoney(part.reduce((t, c) => t + cost.get(c.itemId)! * c.qty / need.get(c.itemId)!, 0)));
}
/** Post a cost from one account to another (wastage), with no stock moving. */
async function moveCost(tx: Tx, ctx: Ctx, r: any, date: string, cost: number, source: Src, memo: string, debit: string, credit: string) {
  if (!(cost > 0)) return null;
  return post(tx, ctx, { companyId: r.company_id, type: 'pos', date, memo, source, lines: [{ account: debit, debit: cost }, { account: credit, credit: cost }] });
}

// --- Sales -----------------------------------------------------------------------------------
export interface SaleLineInput { productId: string; qty: number; discount?: number }
interface InternalLine extends SaleLineInput { consumedCost?: number; description?: string }
export interface SaleInput { customerId?: string; lines: SaleLineInput[]; cash?: number; card?: number; reservationId?: string }

async function ringUp(tx: Tx, ctx: Ctx, shiftId: string, input: { customerId?: string; lines: InternalLine[]; cash?: number; card?: number; serviceCharge?: number; reservationId?: string }) {
  const s = await openShiftOf(tx, shiftId);
  const r = await register(tx, s.register_id);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  if (!input.lines?.length) throw new ValidationError('nothing to sell');
  const acting = actingCtx(r), date = iso(s.date), saleId = crypto.randomUUID();
  let customerId = input.customerId ?? r.customer_id;
  // Charged to a hotel guest's room: an invoice to whoever pays the guest's bill, paid at check-out.
  if (input.reservationId) {
    const g = await one(tx, `SELECT x.party_id, x.status, x.guest_name, h.company_id FROM hot.reservations x JOIN hot.hotels h ON h.id = x.hotel_id WHERE x.id = $1`, [input.reservationId]);
    if (!g || g.company_id !== r.company_id) throw new ValidationError('the guest is not staying in one of this company\'s hotels');
    if (g.status !== 'checked_in') throw new ConflictError(`${g.guest_name} is not in house`);
    if ((input.cash ?? 0) > 0 || (input.card ?? 0) > 0) throw new ValidationError('a bill charged to the room is paid at check-out: take no payment now');
    customerId = g.party_id;
  }
  const lines: any[] = [];
  for (const [i, l] of input.lines.entries()) {
    const p = await one(tx, 'SELECT p.*, i.code, i.name FROM pos.products p JOIN mdm.items i ON i.id = p.item_id WHERE p.id = $1', [l.productId]);
    if (!p || p.company_id !== r.company_id) throw new ValidationError(`line ${i + 1}: the product is not on sale here`);
    if (!p.active) throw new ValidationError(`${p.name} is not on sale`);
    if (!(l.qty > 0)) throw new ValidationError(`line ${i + 1}: the quantity must be positive`);
    const rate = await taxRate(tx, r.company_id, p.tax_code);
    const gross = roundMoney(l.qty * Number(p.price) - (l.discount ?? 0));
    if (gross < 0) throw new ValidationError(`line ${i + 1}: the discount is more than the line`);
    const account = p.kind === 'menu' ? await ensureRoleAccount(tx, r.company_id, 'fnb_revenue') : (await resolveAccount(tx, r.company_id, '4200')).id;
    lines.push({ p, l, rate, gross, account, description: l.description ?? p.name });
  }
  const invLines = lines.map((x) => ({ description: x.description, quantity: x.l.qty, unitPrice: Number(x.p.price) / (1 + x.rate / 100), discount: (x.l.discount ?? 0) / (1 + x.rate / 100),
    taxCode: x.p.tax_code, account: x.account, itemId: x.p.item_id }));
  if ((input.serviceCharge ?? 0) > 0) {
    const rate = await taxRate(tx, r.company_id, r.service_tax_code);
    invLines.push({ description: `Service charge ${Number(r.service_charge_pct)}%`, quantity: 1, unitPrice: input.serviceCharge! / (1 + rate / 100), discount: 0,
      taxCode: r.service_tax_code, account: await ensureRoleAccount(tx, r.company_id, 'service_charge'), itemId: undefined as any });
  }
  const draft = await createInvoice(tx, acting, { companyId: r.company_id, kind: 'sales_invoice', partyId: customerId, date, dueDate: date, lines: invLines,
    source: { type: 'pos.sale', id: saleId }, notes: `Register ${r.code}, shift ${s.no}` });
  const inv = await postInvoice(tx, acting, draft.id);
  const gross = Number(inv.gross_total);
  const card = roundMoney(input.card ?? 0), tendered = roundMoney((input.cash ?? 0) + card);
  if (card > gross + 0.0005) throw new ValidationError(`the card payment is more than the ${gross.toFixed(2)} due`);
  if (tendered + 0.0005 < gross && !input.reservationId) throw new ValidationError(`${gross.toFixed(2)} is due; ${tendered.toFixed(2)} was paid`);
  const change = input.reservationId ? 0 : roundMoney(tendered - gross), cash = roundMoney((input.cash ?? 0) - change);
  if (cash > 0) await recordPayment(tx, acting, { companyId: r.company_id, kind: 'receipt', partyId: customerId, date, bankAccount: r.cash_account_id, amount: cash,
    reference: `Cash, ${inv.no}`, allocations: [{ invoiceId: inv.id, amount: cash }] });
  if (card > 0) await recordPayment(tx, acting, { companyId: r.company_id, kind: 'receipt', partyId: customerId, date, bankAccount: r.card_account_id, amount: card,
    reference: `Card, ${inv.no}`, allocations: [{ invoiceId: inv.id, amount: card }] });
  // Stock: goods as sold, menu items by their recipe unless the kitchen already used them.
  const fresh = lines.filter((x) => x.l.consumedCost === undefined);
  const costs = await consume(tx, acting, r, date, { type: 'pos.sale', id: saleId }, `Cost of sales, ${inv.no}`,
    await sequential(fresh.map((x) => () => components(tx, x.p, x.l.qty))));
  fresh.forEach((x, i) => { x.cost = costs[i]; });
  for (const x of lines) if (x.l.consumedCost !== undefined) x.cost = x.l.consumedCost;
  const il = await many(tx, 'SELECT line_no, net_amount, tax_amount FROM fin.invoice_lines WHERE invoice_id = $1 ORDER BY line_no', [inv.id]);
  const totalCost = roundMoney(lines.reduce((t, x) => t + x.cost, 0));
  await tx.query(`INSERT INTO pos.sales (tenant_id, id, shift_id, register_id, kind, customer_id, invoice_id, net, tax, gross, cash, card, tendered, change, cost, created_by, reservation_id, charged)
    VALUES (app.tenant(), $1, $2, $3, 'sale', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [saleId, s.id, r.id, customerId, inv.id, inv.net_total, inv.tax_total, gross, cash, card, tendered, change, totalCost, ctx.userId, input.reservationId ?? null, input.reservationId ? gross : 0]);
  for (const [i, x] of lines.entries()) {
    await tx.query(`INSERT INTO pos.sale_lines (tenant_id, sale_id, line_no, product_id, description, qty, price, discount, net, tax, cost) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [saleId, i + 1, x.p.id, x.description, x.l.qty, x.p.price, x.l.discount ?? 0, il[i].net_amount, il[i].tax_amount, x.cost]);
  }
  if (invLines.length > lines.length) {
    const sc = il[lines.length];
    await tx.query(`INSERT INTO pos.sale_lines (tenant_id, sale_id, line_no, description, qty, price, net, tax) VALUES (app.tenant(), $1, $2, $3, 1, $4, $5, $6)`,
      [saleId, lines.length + 1, invLines[lines.length].description, input.serviceCharge, sc.net_amount, sc.tax_amount]);
  }
  return saleId;
}

/** Ring up a sale at the till and take the payment (cash, card, or both). */
export async function sell(tx: Tx, ctx: Ctx, shiftId: string, input: SaleInput) {
  return receipt(tx, ctx, await ringUp(tx, ctx, shiftId, input));
}

/** The receipt: a simplified tax invoice, with the seller's tax number. */
export async function receipt(tx: Tx, ctx: Ctx, saleId: string) {
  const x = await one(tx, `SELECT s.*, r.code AS register_code, r.name AS register_name, r.company_id, sh.no AS shift_no, i.no AS invoice_no, i.date AS invoice_date,
      c.name AS customer_name, u.display_name AS cashier, o.refund_no, (SELECT rm.no FROM hot.reservations hr JOIN hot.rooms rm ON rm.id = hr.room_id WHERE hr.id = s.reservation_id) AS room_no,
      (SELECT hr.guest_name FROM hot.reservations hr WHERE hr.id = s.reservation_id) AS guest_name
    FROM pos.sales s JOIN pos.registers r ON r.id = s.register_id JOIN pos.shifts sh ON sh.id = s.shift_id JOIN fin.invoices i ON i.id = s.invoice_id
    JOIN mdm.parties c ON c.id = s.customer_id JOIN iam.users u ON u.id = s.created_by
    LEFT JOIN LATERAL (SELECT oi.no AS refund_no FROM pos.sales os JOIN fin.invoices oi ON oi.id = os.invoice_id WHERE os.id = s.refund_of) o ON true
    WHERE s.id = $1`, [saleId]);
  if (!x) throw new NotFoundError('sale');
  await authorize(tx, ctx, 'pos.sell', { unitId: x.company_id });
  const co = await one(tx, 'SELECT legal_name, tax_registration_no, base_currency FROM fin.companies WHERE unit_id = $1', [x.company_id]);
  const lines = await many(tx, 'SELECT * FROM pos.sale_lines WHERE sale_id = $1 ORDER BY line_no', [saleId]);
  const taxes = await many(tx, `SELECT t.code, t.name, t.rate::float, sum(l.net_amount)::float AS net, sum(l.tax_amount)::float AS tax FROM fin.invoice_lines l JOIN fin.tax_codes t ON t.id = l.tax_code_id
     WHERE l.invoice_id = $1 GROUP BY t.code, t.name, t.rate ORDER BY t.code`, [x.invoice_id]);
  return { ...x, seller: co.legal_name, seller_tax_no: co.tax_registration_no, currency: co.base_currency, lines, taxes };
}

/** Refund items of a sale in the current shift: a credit note, paid back in cash or to the card; goods go back to stock at their cost. */
export async function refund(tx: Tx, ctx: Ctx, saleId: string, input: { lines: Array<{ saleLineId: string; qty: number }>; method: 'cash' | 'card'; reason: string }) {
  const orig = await one(tx, 'SELECT * FROM pos.sales WHERE id = $1 FOR UPDATE', [saleId]);
  if (!orig || orig.kind !== 'sale') throw new NotFoundError('sale');
  const r = await register(tx, orig.register_id);
  await authorize(tx, ctx, 'pos.refund', { unitId: r.company_id });
  if (!input.reason?.trim()) throw new ValidationError('give the reason for the refund');
  const shift = await one(tx, `SELECT * FROM pos.shifts WHERE register_id = $1 AND status = 'open'`, [r.id]);
  if (!shift) throw new ConflictError('open a shift on the register to refund');
  if (orig.reservation_id) throw new ValidationError('the bill was charged to a hotel room: correct it on the guest\'s folio');
  if (input.method === 'card' && !(Number(orig.card) > 0)) throw new ValidationError('the sale was not paid by card: refund it in cash');
  const acting = actingCtx(r), date = iso(shift.date), refundId = crypto.randomUUID();
  const inv = await one(tx, 'SELECT * FROM fin.invoices WHERE id = $1', [orig.invoice_id]);
  const invLines = await many(tx, 'SELECT * FROM fin.invoice_lines WHERE invoice_id = $1 ORDER BY line_no', [inv.id]);
  const picked: { sl: any; il: any; qty: number; share: number; cost?: number }[] = [];
  for (const w of input.lines ?? []) {
    const sl = await one(tx, 'SELECT * FROM pos.sale_lines WHERE id = $1 AND sale_id = $2', [w.saleLineId, saleId]);
    if (!sl) throw new ValidationError('a refund line is not on this sale');
    const done = Number((await one(tx, 'SELECT coalesce(sum(qty), 0) AS q FROM pos.sale_lines WHERE refund_of_line = $1', [sl.id])).q);
    if (!(w.qty > 0) || w.qty > Number(sl.qty) - done + 1e-9) throw new ValidationError(`${sl.description}: ${Number(sl.qty) - done} can still be refunded`);
    const il = invLines.find((l) => l.line_no === sl.line_no);
    picked.push({ sl, il, qty: w.qty, share: w.qty / Number(sl.qty) });
  }
  if (!picked.length) throw new ValidationError('choose what is refunded');
  const tcs = new Map((await many(tx, 'SELECT id, code FROM fin.tax_codes WHERE id = ANY($1)', [picked.map((x) => x.il.tax_code_id)])).map((t) => [t.id, t.code]));
  const draft = await createInvoice(tx, acting, { companyId: r.company_id, kind: 'sales_credit', partyId: orig.customer_id, date, creditOf: inv.id,
    lines: picked.map((x) => ({ description: `Refund: ${x.sl.description}`, quantity: x.qty, unitPrice: Number(x.il.net_amount) / Number(x.sl.qty), taxCode: tcs.get(x.il.tax_code_id)!,
      account: x.il.account_id, itemId: x.il.item_id ?? undefined })),
    source: { type: 'pos.sale', id: refundId }, notes: `Refund of ${inv.no}: ${input.reason}` });
  const cn = await postInvoice(tx, acting, draft.id, { refund: true });
  const amount = Number(cn.gross_total);
  await refundCreditNote(tx, acting, { creditId: cn.id, account: input.method === 'card' ? r.card_account_id : r.cash_account_id, amount, date, reference: `Refund ${input.method}, ${inv.no}` });
  // Goods come back to stock at what they cost; a meal does not.
  const src = { type: 'pos.sale', id: refundId };
  const goods = [];
  for (const x of picked) {
    const p = await one(tx, 'SELECT * FROM pos.products WHERE id = $1', [x.sl.product_id]);
    x.cost = p?.kind === 'goods' ? roundMoney(Number(x.sl.cost) * x.share) : 0;
    if (p?.kind === 'goods') goods.push({ x, p });
  }
  const back = roundMoney(goods.reduce((t, g) => t + g.x.cost!, 0));
  const j = await moveCost(tx, acting, r, date, back, src, `Goods returned, ${cn.no}`, 'role:inventory', 'role:cogs');
  for (const g of goods) {
    await applyMove(tx, acting, { companyId: r.company_id, warehouseId: r.warehouse_id, itemId: g.p.item_id, date, kind: 'adjustment', qty: g.x.qty, value: g.x.cost!, source: src,
      journalId: j?.id ?? null, reason: `Returned, ${cn.no}` });
  }
  const cnl = await many(tx, 'SELECT line_no, net_amount, tax_amount FROM fin.invoice_lines WHERE invoice_id = $1 ORDER BY line_no', [cn.id]);
  await tx.query(`INSERT INTO pos.sales (tenant_id, id, shift_id, register_id, kind, refund_of, customer_id, invoice_id, net, tax, gross, cash, card, cost, reason, created_by)
    VALUES (app.tenant(), $1, $2, $3, 'refund', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [refundId, shift.id, r.id, orig.id, orig.customer_id, cn.id, cn.net_total, cn.tax_total, amount, input.method === 'cash' ? amount : 0, input.method === 'card' ? amount : 0, roundMoney(back), input.reason, ctx.userId]);
  for (const [i, x] of picked.entries()) {
    await tx.query(`INSERT INTO pos.sale_lines (tenant_id, sale_id, line_no, product_id, description, qty, price, net, tax, cost, refund_of_line) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [refundId, i + 1, x.sl.product_id, x.sl.description, x.qty, x.sl.price, cnl[i].net_amount, cnl[i].tax_amount, x.cost, x.sl.id]);
  }
  return receipt(tx, ctx, refundId);
}

/** The shift in figures: takings by payment, refunds, tax, categories, voids, and the cash count (the X report while open, the Z report once closed). */
export async function shiftReport(tx: Tx, ctx: Ctx, shiftId: string) {
  const s = await one(tx, 'SELECT * FROM pos.shifts WHERE id = $1', [shiftId]);
  if (!s) throw new NotFoundError('shift');
  const r = await register(tx, s.register_id);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  const t = await one(tx, `SELECT count(*) FILTER (WHERE kind = 'sale')::int AS sales, count(*) FILTER (WHERE kind = 'refund')::int AS refunds,
      coalesce(sum(gross) FILTER (WHERE kind = 'sale'), 0)::float AS gross_sales, coalesce(sum(gross) FILTER (WHERE kind = 'refund'), 0)::float AS gross_refunds,
      coalesce(sum(tax) FILTER (WHERE kind = 'sale'), 0)::float - coalesce(sum(tax) FILTER (WHERE kind = 'refund'), 0)::float AS tax,
      coalesce(sum(cash) FILTER (WHERE kind = 'sale'), 0)::float AS cash_sales, coalesce(sum(cash) FILTER (WHERE kind = 'refund'), 0)::float AS cash_refunds,
      coalesce(sum(card) FILTER (WHERE kind = 'sale'), 0)::float AS card_sales, coalesce(sum(card) FILTER (WHERE kind = 'refund'), 0)::float AS card_refunds,
      coalesce(sum(charged), 0)::float AS charged,
      coalesce(sum(cost) FILTER (WHERE kind = 'sale'), 0)::float - coalesce(sum(cost) FILTER (WHERE kind = 'refund'), 0)::float AS cost
    FROM pos.sales WHERE shift_id = $1`, [shiftId]);
  const byCategory = await many(tx, `SELECT coalesce(p.category, 'Service charge') AS category,
      sum(CASE WHEN s.kind = 'sale' THEN l.qty ELSE -l.qty END)::float AS qty, sum(CASE WHEN s.kind = 'sale' THEN l.net + l.tax ELSE -(l.net + l.tax) END)::float AS gross
    FROM pos.sale_lines l JOIN pos.sales s ON s.id = l.sale_id LEFT JOIN pos.products p ON p.id = l.product_id WHERE s.shift_id = $1 GROUP BY 1 ORDER BY 3 DESC`, [shiftId]);
  const top = await many(tx, `SELECT l.description, sum(CASE WHEN s.kind = 'sale' THEN l.qty ELSE -l.qty END)::float AS qty,
      sum(CASE WHEN s.kind = 'sale' THEN l.net + l.tax ELSE -(l.net + l.tax) END)::float AS gross
    FROM pos.sale_lines l JOIN pos.sales s ON s.id = l.sale_id WHERE s.shift_id = $1 AND l.product_id IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 10`, [shiftId]);
  const voids = await one(tx, `SELECT count(*)::int AS n, coalesce(sum(l.qty * l.price), 0)::float AS value, coalesce(sum(l.cost), 0)::float AS cost
    FROM pos.order_lines l JOIN pos.orders o ON o.id = l.order_id WHERE o.shift_id = $1 AND l.status = 'void' AND l.sent_at IS NOT NULL`, [shiftId]);
  const expected = roundMoney(Number(s.opening_float) + t.cash_sales - t.cash_refunds);
  return {
    shift: s, register: { id: r.id, code: r.code, name: r.name, kind: r.kind },
    sales: t.sales, refunds: t.refunds, grossSales: roundMoney(t.gross_sales), grossRefunds: roundMoney(t.gross_refunds), netTakings: roundMoney(t.gross_sales - t.gross_refunds),
    tax: roundMoney(t.tax), cost: roundMoney(t.cost), cash: roundMoney(t.cash_sales - t.cash_refunds), card: roundMoney(t.card_sales - t.card_refunds), chargedToRooms: roundMoney(t.charged),
    byCategory, top, voids: { count: voids.n, value: roundMoney(voids.value), cost: roundMoney(voids.cost) },
    openingFloat: Number(s.opening_float), expectedCash: s.status === 'closed' ? Number(s.expected_cash) : expected,
    countedCash: s.counted_cash === null ? null : Number(s.counted_cash), difference: s.difference === null ? null : Number(s.difference),
  };
}

/** Count the cash and close the shift: any difference to what should be in the till goes to 5910 cash over / short. */
export async function closeShift(tx: Tx, ctx: Ctx, shiftId: string, input: { countedCash: number }) {
  const s = await openShiftOf(tx, shiftId);
  const r = await register(tx, s.register_id);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  const open = await one(tx, `SELECT count(*)::int AS n FROM pos.orders WHERE shift_id = $1 AND status = 'open'`, [shiftId]);
  if (open.n) throw new ConflictError(`${open.n} restaurant order(s) are still open: settle or cancel them first`);
  if (!(input.countedCash >= 0)) throw new ValidationError('enter the cash counted in the till');
  const rep = await shiftReport(tx, ctx, shiftId);
  const counted = roundMoney(input.countedCash), diff = roundMoney(counted - rep.expectedCash);
  let journalId = null;
  if (diff !== 0) {
    await ensureRoleAccount(tx, r.company_id, 'cash_over_short');
    const memo = `Cash ${diff > 0 ? 'over' : 'short'}, register ${r.code} shift ${s.no}`;
    const j = await post(tx, actingCtx(r), { companyId: r.company_id, type: 'pos', date: iso(s.date), memo, source: { type: 'pos.shift', id: s.id },
      lines: diff > 0 ? [{ account: r.cash_account_id, debit: diff }, { account: 'role:cash_over_short', credit: diff, description: memo }]
        : [{ account: 'role:cash_over_short', debit: -diff, description: memo }, { account: r.cash_account_id, credit: -diff }] });
    journalId = j.id;
  }
  await tx.query(`UPDATE pos.shifts SET status = 'closed', expected_cash = $2, counted_cash = $3, difference = $4, closed_by = $5, closed_at = now(), journal_id = $6 WHERE id = $1`,
    [s.id, rep.expectedCash, counted, diff, ctx.userId, journalId]);
  return shiftReport(tx, ctx, shiftId);
}

export async function listShifts(tx: Tx, ctx: Ctx, registerId: string) {
  const r = await register(tx, registerId);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  return many(tx, `SELECT s.*, u.display_name AS opened_by_name,
      (SELECT coalesce(sum(CASE WHEN kind = 'sale' THEN gross ELSE -gross END), 0) FROM pos.sales x WHERE x.shift_id = s.id)::float AS takings,
      (SELECT count(*) FROM pos.sales x WHERE x.shift_id = s.id AND kind = 'sale')::int AS sales
    FROM pos.shifts s JOIN iam.users u ON u.id = s.opened_by WHERE s.register_id = $1 ORDER BY s.no DESC LIMIT 60`, [registerId]);
}

export async function listSales(tx: Tx, ctx: Ctx, shiftId: string) {
  const s = await one(tx, 'SELECT register_id FROM pos.shifts WHERE id = $1', [shiftId]);
  if (!s) throw new NotFoundError('shift');
  const r = await register(tx, s.register_id);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  return many(tx, `SELECT x.*, i.no AS invoice_no, c.name AS customer_name FROM pos.sales x JOIN fin.invoices i ON i.id = x.invoice_id JOIN mdm.parties c ON c.id = x.customer_id
    WHERE x.shift_id = $1 ORDER BY x.created_at DESC`, [shiftId]);
}

// --- Restaurant ------------------------------------------------------------------------------
async function order(tx: Tx, id: string) {
  const o = await one(tx, 'SELECT * FROM pos.orders WHERE id = $1 FOR UPDATE', [id]);
  if (!o) throw new NotFoundError('order');
  return o;
}
async function openOrder_(tx: Tx, id: string) {
  const o = await order(tx, id);
  if (o.status !== 'open') throw new ConflictError(`the order is ${o.status}`);
  return o;
}

export async function openOrder(tx: Tx, ctx: Ctx, registerId: string, input: { tableId?: string; covers?: number }) {
  const r = await register(tx, registerId);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  if (r.kind !== 'restaurant') throw new ValidationError('orders are taken on a restaurant register');
  const s = await one(tx, `SELECT * FROM pos.shifts WHERE register_id = $1 AND status = 'open'`, [registerId]);
  if (!s) throw new ConflictError('open a shift first');
  if (input.tableId) {
    const t = await one(tx, 'SELECT * FROM pos.tables WHERE id = $1 AND register_id = $2 AND active', [input.tableId, registerId]);
    if (!t) throw new ValidationError('the table is not in this restaurant');
    if (await one(tx, `SELECT 1 FROM pos.orders WHERE table_id = $1 AND status = 'open'`, [input.tableId])) throw new ConflictError(`table ${t.code} already has an open order`);
  }
  const no = Number((await one(tx, 'SELECT coalesce(max(no), 0) + 1 AS n FROM pos.orders WHERE register_id = $1', [registerId])).n);
  return one(tx, `INSERT INTO pos.orders (tenant_id, register_id, shift_id, no, table_id, covers, opened_by) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6) RETURNING *`,
    [registerId, s.id, no, input.tableId ?? null, input.covers ?? 1, ctx.userId]);
}

export async function addToOrder(tx: Tx, ctx: Ctx, orderId: string, lines: Array<{ productId: string; qty: number; note?: string }>) {
  const o = await openOrder_(tx, orderId);
  const r = await register(tx, o.register_id);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  let n = Number((await one(tx, 'SELECT coalesce(max(line_no), 0) AS n FROM pos.order_lines WHERE order_id = $1', [orderId])).n);
  for (const l of lines ?? []) {
    const p = await one(tx, 'SELECT * FROM pos.products WHERE id = $1', [l.productId]);
    if (!p || p.company_id !== r.company_id || !p.active) throw new ValidationError('a product is not on the menu');
    if (!(l.qty > 0)) throw new ValidationError('the quantity must be positive');
    await tx.query(`INSERT INTO pos.order_lines (tenant_id, order_id, line_no, product_id, qty, price, note) VALUES (app.tenant(), $1, $2, $3, $4, $5, $6)`,
      [orderId, ++n, p.id, l.qty, p.price, l.note ?? null]);
  }
  return getOrder(tx, ctx, orderId);
}

/** Send the new lines to the kitchen: their ingredients are used up from stock now, at cost. */
export async function sendToKitchen(tx: Tx, ctx: Ctx, orderId: string) {
  const o = await openOrder_(tx, orderId);
  const r = await register(tx, o.register_id);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  const lines = await many(tx, `SELECT l.*, p.kind, p.item_id FROM pos.order_lines l JOIN pos.products p ON p.id = l.product_id WHERE l.order_id = $1 AND l.status = 'new' ORDER BY l.line_no`, [orderId]);
  if (!lines.length) throw new ValidationError('nothing new to send');
  const s = await one(tx, 'SELECT date FROM pos.shifts WHERE id = $1', [o.shift_id]);
  const acting = actingCtx(r), date = iso(s.date), src = { type: 'pos.kitchen', id: crypto.randomUUID() };
  const costs = await consume(tx, acting, r, date, src, `Kitchen, order ${o.no}`, await sequential(lines.map((l) => () => components(tx, { id: l.product_id, kind: l.kind, item_id: l.item_id }, Number(l.qty)))));
  for (const [i, l] of lines.entries()) await tx.query(`UPDATE pos.order_lines SET status = 'sent', sent_at = now(), cost = $2 WHERE id = $1`, [l.id, costs[i]]);
  return getOrder(tx, ctx, orderId);
}

export async function markReady(tx: Tx, ctx: Ctx, lineId: string) {
  const l = await one(tx, 'SELECT l.*, o.register_id FROM pos.order_lines l JOIN pos.orders o ON o.id = l.order_id WHERE l.id = $1 FOR UPDATE', [lineId]);
  if (!l) throw new NotFoundError('order line');
  const r = await register(tx, l.register_id);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  if (l.status !== 'sent') throw new ConflictError(`the line is ${l.status}`);
  return one(tx, `UPDATE pos.order_lines SET status = 'ready', ready_at = now() WHERE id = $1 RETURNING *`, [lineId]);
}

/** Take a line off the bill. Once it has gone to the kitchen this needs pos.refund and a reason, and its ingredients become wastage. */
export async function voidLine(tx: Tx, ctx: Ctx, lineId: string, input: { reason?: string }) {
  const l = await one(tx, 'SELECT l.*, o.register_id, o.status AS order_status, o.shift_id, o.no AS order_no FROM pos.order_lines l JOIN pos.orders o ON o.id = l.order_id WHERE l.id = $1 FOR UPDATE', [lineId]);
  if (!l) throw new NotFoundError('order line');
  if (l.order_status !== 'open') throw new ConflictError('the order is closed');
  const r = await register(tx, l.register_id);
  if (l.status === 'void') throw new ConflictError('the line is already void');
  if (l.status === 'new') {
    await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  } else {
    await authorize(tx, ctx, 'pos.refund', { unitId: r.company_id });
    if (!input.reason?.trim()) throw new ValidationError('give the reason: the item was already made');
    const s = await one(tx, 'SELECT date FROM pos.shifts WHERE id = $1', [l.shift_id]);
    await moveCost(tx, actingCtx(r), r, iso(s.date), Number(l.cost), { type: 'pos.void', id: l.id }, `Wastage, voided on order ${l.order_no}: ${input.reason}`, 'role:inventory_adjustments', 'role:cogs');
  }
  return one(tx, `UPDATE pos.order_lines SET status = 'void', void_reason = $2, voided_by = $3 WHERE id = $1 RETURNING *`, [lineId, input.reason ?? null, ctx.userId]);
}

export async function moveOrder(tx: Tx, ctx: Ctx, orderId: string, input: { tableId: string }) {
  const o = await openOrder_(tx, orderId);
  const r = await register(tx, o.register_id);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  const t = await one(tx, 'SELECT * FROM pos.tables WHERE id = $1 AND register_id = $2 AND active', [input.tableId, r.id]);
  if (!t) throw new ValidationError('the table is not in this restaurant');
  if (await one(tx, `SELECT 1 FROM pos.orders WHERE table_id = $1 AND status = 'open' AND id <> $2`, [t.id, o.id])) throw new ConflictError(`table ${t.code} is taken`);
  await tx.query('UPDATE pos.orders SET table_id = $2 WHERE id = $1', [o.id, t.id]);
  return getOrder(tx, ctx, orderId);
}

export async function getOrder(tx: Tx, ctx: Ctx, orderId: string) {
  const o = await one(tx, `SELECT o.*, t.code AS table_code, r.company_id, r.service_charge_pct::float FROM pos.orders o JOIN pos.registers r ON r.id = o.register_id
    LEFT JOIN pos.tables t ON t.id = o.table_id WHERE o.id = $1`, [orderId]);
  if (!o) throw new NotFoundError('order');
  await authorize(tx, ctx, 'pos.sell', { unitId: o.company_id });
  const lines = await many(tx, `SELECT l.*, i.name, p.category FROM pos.order_lines l JOIN pos.products p ON p.id = l.product_id JOIN mdm.items i ON i.id = p.item_id
    WHERE l.order_id = $1 ORDER BY l.line_no`, [orderId]);
  const items = roundMoney(lines.filter((l) => l.status !== 'void').reduce((s, l) => s + Number(l.qty) * Number(l.price), 0));
  const serviceCharge = roundMoney(items * Number(o.service_charge_pct) / 100);
  return { ...o, lines, items, serviceCharge, total: roundMoney(items + serviceCharge) };
}

/** Settle the bill: the order becomes a sale (with the service charge), paid in cash or by card. */
export async function settleOrder(tx: Tx, ctx: Ctx, orderId: string, input: { cash?: number; card?: number; customerId?: string; serviceCharge?: boolean; reservationId?: string }) {
  const o = await openOrder_(tx, orderId);
  const g = await getOrder(tx, ctx, orderId);
  const live = g.lines.filter((l: any) => l.status !== 'void');
  if (!live.length) throw new ValidationError('the order has nothing on it: cancel it instead');
  const lines: InternalLine[] = live.map((l: any) => ({ productId: l.product_id, qty: Number(l.qty), description: l.note ? `${l.name} (${l.note})` : l.name,
    ...(l.status === 'new' ? {} : { consumedCost: Number(l.cost) }) }));
  const saleId = await ringUp(tx, ctx, o.shift_id, { customerId: input.customerId, lines, cash: input.cash, card: input.card, serviceCharge: input.serviceCharge === false ? 0 : g.serviceCharge, reservationId: input.reservationId });
  await tx.query(`UPDATE pos.order_lines SET status = 'sent', sent_at = coalesce(sent_at, now()) WHERE order_id = $1 AND status = 'new'`, [orderId]);
  await tx.query(`UPDATE pos.orders SET status = 'paid', sale_id = $2, closed_at = now() WHERE id = $1`, [orderId, saleId]);
  return receipt(tx, ctx, saleId);
}

export async function cancelOrder(tx: Tx, ctx: Ctx, orderId: string) {
  const o = await openOrder_(tx, orderId);
  const r = await register(tx, o.register_id);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  if (await one(tx, `SELECT 1 FROM pos.order_lines WHERE order_id = $1 AND status IN ('sent','ready')`, [orderId])) throw new ConflictError('items have gone to the kitchen: void them (with a reason) first');
  await tx.query(`UPDATE pos.order_lines SET status = 'void', void_reason = coalesce(void_reason, 'order cancelled') WHERE order_id = $1 AND status = 'new'`, [orderId]);
  return one(tx, `UPDATE pos.orders SET status = 'cancelled', closed_at = now() WHERE id = $1 RETURNING *`, [orderId]);
}

/** The floor: every table with its open order, and take-away orders. */
export async function floor(tx: Tx, ctx: Ctx, registerId: string) {
  const r = await register(tx, registerId);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  const tables = await many(tx, `SELECT t.*, o.id AS order_id, o.no AS order_no, o.covers, o.opened_at FROM pos.tables t
    LEFT JOIN pos.orders o ON o.table_id = t.id AND o.status = 'open' WHERE t.register_id = $1 AND t.active ORDER BY t.area, t.code`, [registerId]);
  const open = await many(tx, `SELECT o.*, t.code AS table_code,
      (SELECT coalesce(sum(qty * price), 0) FROM pos.order_lines l WHERE l.order_id = o.id AND l.status <> 'void')::float AS items,
      (SELECT count(*) FROM pos.order_lines l WHERE l.order_id = o.id AND l.status = 'new')::int AS unsent
    FROM pos.orders o LEFT JOIN pos.tables t ON t.id = o.table_id WHERE o.register_id = $1 AND o.status = 'open' ORDER BY o.no`, [registerId]);
  return { tables: tables.map((t) => ({ ...t, order: open.find((o) => o.id === t.order_id) ?? null })), orders: open };
}

/** What the kitchen has to make, oldest first. */
export async function kitchenQueue(tx: Tx, ctx: Ctx, registerId: string) {
  const r = await register(tx, registerId);
  await authorize(tx, ctx, 'pos.sell', { unitId: r.company_id });
  return many(tx, `SELECT l.id, l.qty::float, l.note, l.sent_at, i.name, o.no AS order_no, t.code AS table_code,
      floor(extract(epoch FROM now() - l.sent_at) / 60)::int AS minutes
    FROM pos.order_lines l JOIN pos.orders o ON o.id = l.order_id JOIN pos.products p ON p.id = l.product_id JOIN mdm.items i ON i.id = p.item_id
    LEFT JOIN pos.tables t ON t.id = o.table_id WHERE o.register_id = $1 AND o.status = 'open' AND l.status = 'sent' ORDER BY l.sent_at, o.no, l.line_no`, [registerId]);
}

/** Takings by day and register, with the best sellers, for a date range. */
export async function salesSummary(tx: Tx, ctx: Ctx, companyId: string, input: { from: string; to: string }) {
  await authorize(tx, ctx, 'pos.sell', { unitId: companyId });
  const days = await many(tx, `SELECT sh.date, r.code AS register, count(*) FILTER (WHERE s.kind = 'sale')::int AS sales,
      sum(CASE WHEN s.kind = 'sale' THEN s.gross ELSE -s.gross END)::float AS takings,
      sum(CASE WHEN s.kind = 'sale' THEN s.net ELSE -s.net END)::float AS net, sum(CASE WHEN s.kind = 'sale' THEN s.cost ELSE -s.cost END)::float AS cost
    FROM pos.sales s JOIN pos.shifts sh ON sh.id = s.shift_id JOIN pos.registers r ON r.id = s.register_id
    WHERE r.company_id = $1 AND sh.date BETWEEN $2 AND $3 GROUP BY 1, 2 ORDER BY 1, 2`, [companyId, input.from, input.to]);
  const top = await many(tx, `SELECT l.description, sum(CASE WHEN s.kind = 'sale' THEN l.qty ELSE -l.qty END)::float AS qty,
      sum(CASE WHEN s.kind = 'sale' THEN l.net + l.tax ELSE -(l.net + l.tax) END)::float AS gross, sum(CASE WHEN s.kind = 'sale' THEN l.cost ELSE -l.cost END)::float AS cost
    FROM pos.sale_lines l JOIN pos.sales s ON s.id = l.sale_id JOIN pos.shifts sh ON sh.id = s.shift_id JOIN pos.registers r ON r.id = s.register_id
    WHERE r.company_id = $1 AND sh.date BETWEEN $2 AND $3 AND l.product_id IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 20`, [companyId, input.from, input.to]);
  return { days: days.map((d) => ({ ...d, date: iso(d.date), margin: roundMoney(d.net - d.cost) })), top };
}
