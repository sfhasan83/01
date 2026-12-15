-- =============================================================================
-- Phase 6j: retail point of sale and restaurants.
--   * Registers (tills) for a shop or a restaurant, each with its stock
--     location, cash and card accounts and walk-in customer, and the person
--     in whose name its finance documents are made.
--   * Products on sale: goods from stock, or menu items with a recipe of
--     ingredients used up from stock.
--   * Shifts with an opening float, every sale a tax invoice paid at once in
--     cash and by card, refunds as credit notes, and the cash-up with any
--     difference posted as cash over or short (the Z report).
--   * Restaurants: tables, orders (tickets) sent to the kitchen, the kitchen
--     queue, voids, the service charge, and the bill settled into a sale.
-- =============================================================================

CREATE SCHEMA pos;

ALTER TABLE fin.journals DROP CONSTRAINT journals_type_check;
ALTER TABLE fin.journals ADD CONSTRAINT journals_type_check CHECK (type IN ('manual','opening','sales_invoice','sales_credit',
  'purchase_invoice','purchase_credit','receipt','payment','write_off','vat_return','tax_provision','closing','reversal',
  'inventory','goods_receipt','delivery','payroll','payroll_payment','gratuity','bank','depreciation','asset_disposal',
  'timesheet','production','maintenance','fuel','expense_claim','expense_payment','contract','lease','pos'));


CREATE TABLE pos.registers (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('retail','restaurant')),
  warehouse_id uuid NOT NULL,                         -- goods are sold, and ingredients used, from here
  cash_account_id uuid NOT NULL,
  card_account_id uuid NOT NULL,                      -- card takings until the acquirer pays them out
  customer_id uuid NOT NULL,                          -- the walk-in customer, when the buyer is not named
  service_charge_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (service_charge_pct >= 0 AND service_charge_pct <= 25),
  service_tax_code text,                              -- tax on the service charge (restaurants)
  acting_user_id uuid NOT NULL,                       -- invoices and receipts are made in this person's name
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES inv.warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, cash_account_id) REFERENCES fin.accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, card_account_id) REFERENCES fin.accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES mdm.parties(tenant_id, id),
  FOREIGN KEY (tenant_id, acting_user_id) REFERENCES iam.users(tenant_id, id)
);

CREATE TABLE pos.products (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  item_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('goods','menu')),  -- goods come out of stock; a menu item uses its recipe
  category text NOT NULL DEFAULT 'General',
  price numeric(20,4) NOT NULL CHECK (price >= 0),     -- shelf or menu price, with tax
  tax_code text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, item_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES mdm.items(tenant_id, id)
);

CREATE TABLE pos.recipe_lines (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL,
  ingredient_id uuid NOT NULL,                         -- a stock item
  qty numeric(20,4) NOT NULL CHECK (qty > 0),          -- per portion, in the ingredient's base unit
  UNIQUE (tenant_id, product_id, ingredient_id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES pos.products(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, ingredient_id) REFERENCES mdm.items(tenant_id, id)
);

CREATE TABLE pos.shifts (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  register_id uuid NOT NULL,
  no int NOT NULL,
  date date NOT NULL,                                  -- the business day
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  opening_float numeric(20,2) NOT NULL DEFAULT 0 CHECK (opening_float >= 0),
  opened_by uuid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  expected_cash numeric(20,2),
  counted_cash numeric(20,2),
  difference numeric(20,2),
  closed_by uuid,
  closed_at timestamptz,
  journal_id uuid,                                     -- cash over or short
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, register_id, no),
  FOREIGN KEY (tenant_id, register_id) REFERENCES pos.registers(tenant_id, id),
  FOREIGN KEY (tenant_id, journal_id) REFERENCES fin.journals(tenant_id, id)
);
CREATE UNIQUE INDEX shifts_one_open ON pos.shifts (tenant_id, register_id) WHERE status = 'open';

CREATE TABLE pos.tables (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  register_id uuid NOT NULL,
  code text NOT NULL,
  area text NOT NULL DEFAULT 'Main',
  seats int NOT NULL DEFAULT 4 CHECK (seats > 0),
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, register_id, code),
  FOREIGN KEY (tenant_id, register_id) REFERENCES pos.registers(tenant_id, id)
);

CREATE TABLE pos.sales (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id uuid NOT NULL,
  register_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('sale','refund')),
  refund_of uuid,
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,                            -- the tax invoice, or the credit note of a refund
  net numeric(20,2) NOT NULL,
  tax numeric(20,2) NOT NULL,
  gross numeric(20,2) NOT NULL,
  cash numeric(20,2) NOT NULL DEFAULT 0,               -- kept in the till (tendered less change); paid out on a refund
  card numeric(20,2) NOT NULL DEFAULT 0,
  tendered numeric(20,2) NOT NULL DEFAULT 0,
  change numeric(20,2) NOT NULL DEFAULT 0,
  cost numeric(20,2) NOT NULL DEFAULT 0,
  reason text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, shift_id) REFERENCES pos.shifts(tenant_id, id),
  FOREIGN KEY (tenant_id, register_id) REFERENCES pos.registers(tenant_id, id),
  FOREIGN KEY (tenant_id, refund_of) REFERENCES pos.sales(tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES mdm.parties(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES fin.invoices(tenant_id, id)
);
CREATE INDEX ON pos.sales (tenant_id, shift_id);

CREATE TABLE pos.sale_lines (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id uuid NOT NULL,
  line_no int NOT NULL,
  product_id uuid,                                     -- none for the service charge
  description text NOT NULL,
  qty numeric(20,3) NOT NULL CHECK (qty > 0),
  price numeric(20,4) NOT NULL,                        -- with tax
  discount numeric(20,2) NOT NULL DEFAULT 0,           -- with tax
  net numeric(20,2) NOT NULL,
  tax numeric(20,2) NOT NULL,
  cost numeric(20,2) NOT NULL DEFAULT 0,
  refund_of_line uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, sale_id) REFERENCES pos.sales(tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES pos.products(tenant_id, id),
  FOREIGN KEY (tenant_id, refund_of_line) REFERENCES pos.sale_lines(tenant_id, id)
);

CREATE TABLE pos.orders (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  register_id uuid NOT NULL,
  shift_id uuid NOT NULL,
  no int NOT NULL,
  table_id uuid,                                       -- none for take-away
  covers int NOT NULL DEFAULT 1 CHECK (covers > 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','cancelled')),
  sale_id uuid,
  opened_by uuid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, register_id, no),
  FOREIGN KEY (tenant_id, register_id) REFERENCES pos.registers(tenant_id, id),
  FOREIGN KEY (tenant_id, shift_id) REFERENCES pos.shifts(tenant_id, id),
  FOREIGN KEY (tenant_id, table_id) REFERENCES pos.tables(tenant_id, id),
  FOREIGN KEY (tenant_id, sale_id) REFERENCES pos.sales(tenant_id, id)
);
CREATE UNIQUE INDEX orders_one_per_table ON pos.orders (tenant_id, table_id) WHERE status = 'open' AND table_id IS NOT NULL;

CREATE TABLE pos.order_lines (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  line_no int NOT NULL,
  product_id uuid NOT NULL,
  qty numeric(20,3) NOT NULL CHECK (qty > 0),
  price numeric(20,4) NOT NULL,
  note text,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','sent','ready','void')),
  sent_at timestamptz,
  ready_at timestamptz,
  cost numeric(20,2) NOT NULL DEFAULT 0,               -- ingredients used up when it went to the kitchen
  void_reason text,
  voided_by uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, order_id, line_no),
  FOREIGN KEY (tenant_id, order_id) REFERENCES pos.orders(tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES pos.products(tenant_id, id)
);

-- --- Security --------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos.registers','pos.products','pos.recipe_lines','pos.shifts','pos.tables','pos.sales','pos.sale_lines','pos.orders','pos.order_lines']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = app.tenant()) WITH CHECK (tenant_id = app.tenant())', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['pos.registers','pos.products','pos.recipe_lines','pos.shifts','pos.tables','pos.sales','pos.order_lines']
  LOOP
    EXECUTE format('CREATE TRIGGER audit_capture AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', t);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA pos TO baats_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pos TO baats_app;

INSERT INTO ref.permissions (code, engine, description) VALUES
  ('pos.manage','pos','Set up registers, products, prices, recipes and tables'),
  ('pos.sell','pos','Open and close shifts, ring up sales and take restaurant orders'),
  ('pos.refund','pos','Refund sales and void items already sent to the kitchen');
