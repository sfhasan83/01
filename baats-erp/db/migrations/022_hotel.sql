-- =============================================================================
-- Phase 6k: hotels (hospitality).
--   * Hotels with their room types, rooms, seasonal rates, the guests' account
--     for walk-in guests, the service charge, the municipality (city) fee and
--     the tourism fee per room night, and the hotel's business date.
--   * Reservations with availability by room type, deposits, check-in to a
--     clean room, check-out with the folio invoiced and paid, early departures,
--     no-shows and cancellations with a fee.
--   * Charges on the folio: each night's room, service charge and fees posted by
--     the night audit (Dr unbilled guest charges, Cr revenue or fees payable),
--     extras posted as they happen, and restaurant bills charged to the room.
--   * Housekeeping status of each room.
-- =============================================================================

CREATE SCHEMA hot;

ALTER TABLE fin.journals DROP CONSTRAINT journals_type_check;
ALTER TABLE fin.journals ADD CONSTRAINT journals_type_check CHECK (type IN ('manual','opening','sales_invoice','sales_credit',
  'purchase_invoice','purchase_credit','receipt','payment','write_off','vat_return','tax_provision','closing','reversal',
  'inventory','goods_receipt','delivery','payroll','payroll_payment','gratuity','bank','depreciation','asset_disposal',
  'timesheet','production','maintenance','fuel','expense_claim','expense_payment','contract','lease','pos','hotel'));

CREATE TABLE hot.hotels (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  guest_party_id uuid NOT NULL,                       -- the account for guests who pay for themselves
  tax_code text NOT NULL,                             -- on rooms, the service charge and extras
  service_charge_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (service_charge_pct >= 0 AND service_charge_pct <= 25),
  city_fee_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (city_fee_pct >= 0 AND city_fee_pct <= 25),
  city_fee_tax_code text,
  tourism_fee numeric(20,3) NOT NULL DEFAULT 0 CHECK (tourism_fee >= 0),   -- per room night
  tourism_fee_tax_code text,
  cash_account_id uuid NOT NULL,
  card_account_id uuid NOT NULL,
  acting_user_id uuid NOT NULL,                       -- invoices and receipts are made in this person's name
  business_date date NOT NULL,                        -- the night audit moves it on a day
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, guest_party_id) REFERENCES mdm.parties(tenant_id, id),
  FOREIGN KEY (tenant_id, cash_account_id) REFERENCES fin.accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, card_account_id) REFERENCES fin.accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, acting_user_id) REFERENCES iam.users(tenant_id, id)
);

CREATE TABLE hot.room_types (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  base_rate numeric(20,3) NOT NULL CHECK (base_rate >= 0),   -- per night, before tax and fees
  max_guests int NOT NULL DEFAULT 2 CHECK (max_guests > 0),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, hotel_id, code),
  FOREIGN KEY (tenant_id, hotel_id) REFERENCES hot.hotels(tenant_id, id)
);

CREATE TABLE hot.seasonal_rates (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_type_id uuid NOT NULL,
  from_date date NOT NULL,
  to_date date NOT NULL,
  rate numeric(20,3) NOT NULL CHECK (rate >= 0),
  name text,
  CHECK (to_date >= from_date),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, room_type_id) REFERENCES hot.room_types(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE hot.rooms (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id uuid NOT NULL,
  room_type_id uuid NOT NULL,
  no text NOT NULL,
  floor text,
  housekeeping text NOT NULL DEFAULT 'clean' CHECK (housekeeping IN ('clean','dirty','inspected','out_of_order')),
  note text,
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, hotel_id, no),
  FOREIGN KEY (tenant_id, hotel_id) REFERENCES hot.hotels(tenant_id, id),
  FOREIGN KEY (tenant_id, room_type_id) REFERENCES hot.room_types(tenant_id, id)
);

CREATE TABLE hot.reservations (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id uuid NOT NULL,
  no int NOT NULL,
  party_id uuid NOT NULL,                             -- who pays: the guests' account, or a company (city ledger)
  guest_name text NOT NULL,
  phone text,
  email text,
  room_type_id uuid NOT NULL,
  room_id uuid,
  arrival date NOT NULL,
  departure date NOT NULL,
  adults int NOT NULL DEFAULT 1 CHECK (adults > 0),
  children int NOT NULL DEFAULT 0 CHECK (children >= 0),
  rate numeric(20,3),                                 -- agreed nightly rate; null uses the rate of each night
  source text NOT NULL DEFAULT 'direct',
  status text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','checked_in','checked_out','cancelled','no_show')),
  notes text,
  checked_in_at timestamptz,
  checked_out_at timestamptz,
  invoice_id uuid,                                    -- the folio's invoice at check-out (or the cancellation fee)
  cancel_reason text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (departure > arrival),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, hotel_id, no),
  FOREIGN KEY (tenant_id, hotel_id) REFERENCES hot.hotels(tenant_id, id),
  FOREIGN KEY (tenant_id, party_id) REFERENCES mdm.parties(tenant_id, id),
  FOREIGN KEY (tenant_id, room_type_id) REFERENCES hot.room_types(tenant_id, id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES hot.rooms(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES fin.invoices(tenant_id, id)
);
CREATE INDEX ON hot.reservations (tenant_id, hotel_id, arrival, departure);
CREATE UNIQUE INDEX reservations_one_guest_per_room ON hot.reservations (tenant_id, room_id) WHERE status = 'checked_in';

CREATE TABLE hot.charges (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL,
  date date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('room','service_charge','city_fee','tourism_fee','extra','cancellation','no_show')),
  description text NOT NULL,
  net numeric(20,3) NOT NULL,
  tax_code text NOT NULL,
  account_id uuid NOT NULL,                           -- where the charge was earned (revenue, or fees payable)
  journal_id uuid,
  invoice_id uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES hot.reservations(tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES fin.accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, journal_id) REFERENCES fin.journals(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES fin.invoices(tenant_id, id)
);
CREATE UNIQUE INDEX charges_one_night ON hot.charges (tenant_id, reservation_id, date, kind) WHERE kind IN ('room','service_charge','city_fee','tourism_fee');

CREATE TABLE hot.payments (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('deposit','settlement','refund')),
  method text NOT NULL CHECK (method IN ('cash','card','bank')),
  amount numeric(20,3) NOT NULL,
  date date NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES hot.reservations(tenant_id, id),
  FOREIGN KEY (tenant_id, payment_id) REFERENCES fin.payments(tenant_id, id)
);

CREATE TABLE hot.audits (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id uuid NOT NULL,
  date date NOT NULL,
  rooms_sold int NOT NULL,
  rooms_available int NOT NULL,
  room_revenue numeric(20,3) NOT NULL,
  no_shows int NOT NULL DEFAULT 0,
  journal_id uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, hotel_id, date),
  FOREIGN KEY (tenant_id, hotel_id) REFERENCES hot.hotels(tenant_id, id),
  FOREIGN KEY (tenant_id, journal_id) REFERENCES fin.journals(tenant_id, id)
);

-- Part of a payment settled without a document: an advance (a deposit) paid back,
-- and the refund itself. What is open on a payment is its amount less its
-- allocations and this.
ALTER TABLE fin.payments ADD COLUMN cleared numeric(20,3) NOT NULL DEFAULT 0 CHECK (cleared >= 0);
ALTER TABLE fin.payments ADD COLUMN refund_of uuid;
ALTER TABLE fin.payments ADD CONSTRAINT payments_refund_of_fk FOREIGN KEY (tenant_id, refund_of) REFERENCES fin.payments(tenant_id, id);

-- Restaurant bills charged to a guest's room.
ALTER TABLE pos.sales ADD COLUMN reservation_id uuid;
ALTER TABLE pos.sales ADD COLUMN charged numeric(20,3) NOT NULL DEFAULT 0;
ALTER TABLE pos.sales ADD CONSTRAINT sales_reservation_fk FOREIGN KEY (tenant_id, reservation_id) REFERENCES hot.reservations(tenant_id, id);

-- --- Security --------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hot.hotels','hot.room_types','hot.seasonal_rates','hot.rooms','hot.reservations','hot.charges','hot.payments','hot.audits']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = app.tenant()) WITH CHECK (tenant_id = app.tenant())', t);
    EXECUTE format('CREATE TRIGGER audit_capture AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', t);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA hot TO baats_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA hot TO baats_app;

INSERT INTO ref.permissions (code, engine, description) VALUES
  ('hot.manage','hot','Set up hotels, room types, rooms and rates'),
  ('hot.frontdesk','hot','Take reservations and deposits, check guests in and out, post charges and keep housekeeping'),
  ('hot.audit','hot','Run the night audit and waive or adjust charges');
