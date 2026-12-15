-- =============================================================================
-- Phase 6i: industry extensions.
--   * Contracting: a main contract with its bill of quantities (BOQ) and
--     variations, interim payment certificates (IPCs) that bill the work done
--     to date less what was billed before, retention held by the client and
--     released later, an advance payment recovered from each certificate,
--     and subcontracts certified the same way with retention kept back.
--     Every contract has a project, so costs and revenue meet on it.
--   * Property leasing: properties and their units, tenancy contracts with
--     a rent schedule, the post-dated cheques that pay it (held, deposited,
--     bounced or returned), rent invoiced into deferred revenue and earned
--     month by month, security deposits, renewals and early termination.
-- =============================================================================

CREATE SCHEMA con;
CREATE SCHEMA re;

-- Journals for retention received and paid (contract) and for rent, cheques and deposits (lease).
ALTER TABLE fin.journals DROP CONSTRAINT journals_type_check;
ALTER TABLE fin.journals ADD CONSTRAINT journals_type_check CHECK (type IN ('manual','opening','sales_invoice','sales_credit',
  'purchase_invoice','purchase_credit','receipt','payment','write_off','vat_return','tax_provision','closing','reversal',
  'inventory','goods_receipt','delivery','payroll','payroll_payment','gratuity','bank','depreciation','asset_disposal',
  'timesheet','production','maintenance','fuel','expense_claim','expense_payment','contract','lease'));

-- --- Contracting --------------------------------------------------------------------------
CREATE TABLE con.contracts (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  customer_id uuid NOT NULL,
  project_id uuid NOT NULL,                           -- costs and revenue of the contract meet on this project
  currency char(3) NOT NULL REFERENCES ref.currencies(code),
  tax_code text NOT NULL,
  retention_pct numeric(5,2) NOT NULL DEFAULT 10 CHECK (retention_pct >= 0 AND retention_pct <= 50),
  retention_cap_pct numeric(5,2) CHECK (retention_cap_pct > 0 AND retention_cap_pct <= 50),   -- of the contract value; none = no cap
  advance_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (advance_pct >= 0 AND advance_pct <= 50),
  advance_payment_id uuid,                            -- the client's advance (a receipt left on account), recovered from each certificate
  defects_months int NOT NULL DEFAULT 12 CHECK (defects_months >= 0),
  start_date date NOT NULL,
  end_date date,
  completion_date date,                               -- practical completion: the defects liability period runs from here
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed','closed')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES mdm.parties(tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES prj.projects(tenant_id, id),
  FOREIGN KEY (tenant_id, advance_payment_id) REFERENCES fin.payments(tenant_id, id)
);

CREATE TABLE con.variations (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id uuid NOT NULL,
  no int NOT NULL,
  description text NOT NULL,
  quantity numeric(20,3) NOT NULL CHECK (quantity > 0),
  unit text NOT NULL DEFAULT 'item',
  rate numeric(20,4) NOT NULL,                        -- negative for an omission
  amount numeric(20,2) NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  client_ref text,                                    -- the client's variation order number
  decided_by uuid,
  decided_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, contract_id, no),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES con.contracts(tenant_id, id)
);

CREATE TABLE con.boq_items (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id uuid NOT NULL,
  line_no int NOT NULL,
  item_no text NOT NULL,                              -- the BOQ reference, like 2.1.3, or VO-1 for a variation
  description text NOT NULL,
  unit text NOT NULL,
  quantity numeric(20,3) NOT NULL CHECK (quantity > 0),
  rate numeric(20,4) NOT NULL,
  amount numeric(20,2) NOT NULL,
  variation_id uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, contract_id, line_no),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES con.contracts(tenant_id, id),
  FOREIGN KEY (tenant_id, variation_id) REFERENCES con.variations(tenant_id, id)
);

CREATE TABLE con.certificates (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id uuid NOT NULL,
  no int NOT NULL,
  date date NOT NULL,
  period_to date NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted')),
  cumulative_work numeric(20,2) NOT NULL,
  previous_work numeric(20,2) NOT NULL,
  work_this numeric(20,2) NOT NULL,
  retention_cumulative numeric(20,2) NOT NULL,
  retention_this numeric(20,2) NOT NULL,
  advance_recovery_cumulative numeric(20,2) NOT NULL,
  advance_recovery_this numeric(20,2) NOT NULL,
  tax numeric(20,2),
  net_due numeric(20,2),                              -- what the client pays for this certificate: work and tax, less retention and advance recovery
  client_ref text,                                    -- the client's or consultant's certificate number
  invoice_id uuid,
  retention_payment_id uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, contract_id, no),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES con.contracts(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES fin.invoices(tenant_id, id),
  FOREIGN KEY (tenant_id, retention_payment_id) REFERENCES fin.payments(tenant_id, id)
);

CREATE TABLE con.certificate_lines (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  certificate_id uuid NOT NULL,
  boq_item_id uuid NOT NULL,
  cumulative_qty numeric(20,3) NOT NULL,
  cumulative_amount numeric(20,2) NOT NULL,
  UNIQUE (tenant_id, certificate_id, boq_item_id),
  FOREIGN KEY (tenant_id, certificate_id) REFERENCES con.certificates(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, boq_item_id) REFERENCES con.boq_items(tenant_id, id)
);

-- Retention the client pays back (half at completion, the rest after the defects period, or as agreed).
CREATE TABLE con.retention_receipts (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id uuid NOT NULL,
  date date NOT NULL,
  amount numeric(20,2) NOT NULL CHECK (amount > 0),
  reference text,
  journal_id uuid NOT NULL,
  created_by uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES con.contracts(tenant_id, id),
  FOREIGN KEY (tenant_id, journal_id) REFERENCES fin.journals(tenant_id, id)
);

CREATE TABLE con.subcontracts (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  contract_id uuid NOT NULL,
  code text NOT NULL,
  description text NOT NULL,
  supplier_id uuid NOT NULL,
  value numeric(20,2) NOT NULL CHECK (value > 0),
  retention_pct numeric(5,2) NOT NULL DEFAULT 10 CHECK (retention_pct >= 0 AND retention_pct <= 50),
  tax_code text NOT NULL,
  cost_account text NOT NULL DEFAULT '5020',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES con.contracts(tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES mdm.parties(tenant_id, id)
);

CREATE TABLE con.sub_certificates (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subcontract_id uuid NOT NULL,
  no int NOT NULL,
  date date NOT NULL,
  cumulative_pct numeric(7,3) NOT NULL CHECK (cumulative_pct > 0 AND cumulative_pct <= 100),
  cumulative_work numeric(20,2) NOT NULL,
  previous_work numeric(20,2) NOT NULL,
  work_this numeric(20,2) NOT NULL,
  retention_this numeric(20,2) NOT NULL,
  supplier_ref text,                                  -- the subcontractor's own invoice number
  invoice_id uuid NOT NULL,
  retention_payment_id uuid,
  created_by uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, subcontract_id, no),
  FOREIGN KEY (tenant_id, subcontract_id) REFERENCES con.subcontracts(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES fin.invoices(tenant_id, id),
  FOREIGN KEY (tenant_id, retention_payment_id) REFERENCES fin.payments(tenant_id, id)
);

CREATE TABLE con.sub_retention_payments (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subcontract_id uuid NOT NULL,
  date date NOT NULL,
  amount numeric(20,2) NOT NULL CHECK (amount > 0),
  reference text,
  journal_id uuid NOT NULL,
  created_by uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, subcontract_id) REFERENCES con.subcontracts(tenant_id, id),
  FOREIGN KEY (tenant_id, journal_id) REFERENCES fin.journals(tenant_id, id)
);

-- --- Property leasing ---------------------------------------------------------------------
CREATE TABLE re.properties (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  address text,
  city text,
  plot_no text,                                       -- land department plot or title number
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id)
);

CREATE TABLE re.units (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  code text NOT NULL,
  unit_type text NOT NULL CHECK (unit_type IN ('apartment','villa','office','shop','warehouse','parking','other')),
  area_sqm numeric(12,2),
  bedrooms int,
  market_rent numeric(20,2) NOT NULL DEFAULT 0,       -- yearly asking rent, for the vacancy figures
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, property_id, code),
  FOREIGN KEY (tenant_id, property_id) REFERENCES re.properties(tenant_id, id)
);

CREATE TABLE re.leases (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  unit_id uuid NOT NULL,
  customer_id uuid NOT NULL,                          -- the tenant (a customer in BAATS)
  no text NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  annual_rent numeric(20,2) NOT NULL CHECK (annual_rent > 0),
  total_rent numeric(20,2) NOT NULL,                  -- for the whole term
  installments int NOT NULL CHECK (installments IN (1,2,3,4,6,12)),
  tax_code text NOT NULL,                             -- exempt for homes in the UAE, standard rated for commercial units
  deposit numeric(20,2) NOT NULL DEFAULT 0 CHECK (deposit >= 0),
  registration_no text,                               -- Ejari, Tawtheeq or the local tenancy registration
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','ended','terminated')),
  renewed_from uuid,
  terminated_on date,
  notes text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date > start_date),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, no),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, unit_id) REFERENCES re.units(tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES mdm.parties(tenant_id, id),
  FOREIGN KEY (tenant_id, renewed_from) REFERENCES re.leases(tenant_id, id)
);

CREATE TABLE re.rent_schedule (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lease_id uuid NOT NULL,
  seq int NOT NULL,
  due_date date NOT NULL,
  period_from date NOT NULL,
  period_to date NOT NULL,
  amount numeric(20,2) NOT NULL CHECK (amount > 0),   -- before tax
  invoice_id uuid,
  cancelled boolean NOT NULL DEFAULT false,           -- not due after an early termination
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, lease_id, seq),
  FOREIGN KEY (tenant_id, lease_id) REFERENCES re.leases(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES fin.invoices(tenant_id, id)
);

CREATE TABLE re.cheques (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  schedule_id uuid,                                   -- the instalment the cheque pays
  cheque_no text NOT NULL,
  bank_name text NOT NULL,
  due_date date NOT NULL,
  amount numeric(20,2) NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'held' CHECK (status IN ('held','deposited','bounced','returned')),
  payment_id uuid NOT NULL,                           -- the receipt into post-dated cheques received
  deposited_on date,
  deposit_journal_id uuid,
  bank_account_id uuid,
  bounced_on date,
  bounce_reason text,
  bounce_invoice_id uuid,                             -- the tenant is billed again for a bounced or returned cheque
  replaces_id uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, lease_id) REFERENCES re.leases(tenant_id, id),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES re.rent_schedule(tenant_id, id),
  FOREIGN KEY (tenant_id, payment_id) REFERENCES fin.payments(tenant_id, id),
  FOREIGN KEY (tenant_id, deposit_journal_id) REFERENCES fin.journals(tenant_id, id),
  FOREIGN KEY (tenant_id, bank_account_id) REFERENCES fin.accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, bounce_invoice_id) REFERENCES fin.invoices(tenant_id, id),
  FOREIGN KEY (tenant_id, replaces_id) REFERENCES re.cheques(tenant_id, id)
);
CREATE INDEX ON re.cheques (tenant_id, company_id, status, due_date);

-- Rent earned month by month, out of deferred revenue into rental income.
CREATE TABLE re.recognitions (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lease_id uuid NOT NULL,
  month date NOT NULL,                                -- first day of the month
  amount numeric(20,2) NOT NULL,
  journal_id uuid NOT NULL,
  UNIQUE (tenant_id, lease_id, month),
  FOREIGN KEY (tenant_id, lease_id) REFERENCES re.leases(tenant_id, id),
  FOREIGN KEY (tenant_id, journal_id) REFERENCES fin.journals(tenant_id, id)
);

CREATE TABLE re.deposit_moves (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lease_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('received','refunded','kept')),
  date date NOT NULL,
  amount numeric(20,2) NOT NULL CHECK (amount > 0),
  reason text,
  journal_id uuid NOT NULL,
  created_by uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, lease_id) REFERENCES re.leases(tenant_id, id),
  FOREIGN KEY (tenant_id, journal_id) REFERENCES fin.journals(tenant_id, id)
);

-- --- Security --------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['con.contracts','con.variations','con.boq_items','con.certificates','con.certificate_lines','con.retention_receipts',
                           'con.subcontracts','con.sub_certificates','con.sub_retention_payments',
                           're.properties','re.units','re.leases','re.rent_schedule','re.cheques','re.recognitions','re.deposit_moves']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = app.tenant()) WITH CHECK (tenant_id = app.tenant())', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['con.contracts','con.variations','con.boq_items','con.certificates','con.retention_receipts','con.subcontracts',
                           'con.sub_certificates','con.sub_retention_payments','re.properties','re.units','re.leases','re.cheques','re.deposit_moves']
  LOOP
    EXECUTE format('CREATE TRIGGER audit_capture AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', t);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA con, re TO baats_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA con, re TO baats_app;

INSERT INTO ref.permissions (code, engine, description) VALUES
  ('con.manage','con','Set up construction contracts, their bill of quantities, variations and subcontracts'),
  ('con.certify','con','Issue payment certificates to clients and certify subcontractors, which posts invoices'),
  ('re.manage','re','Set up properties, units and tenancy contracts, and take tenants'' cheques and deposits'),
  ('re.post','re','Invoice rent, earn it month by month, deposit cheques and refund deposits');
