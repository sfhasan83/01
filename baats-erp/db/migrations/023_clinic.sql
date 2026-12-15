-- =============================================================================
-- Phase 6l: clinics (healthcare).
--   * Clinics with their practitioners, a price list of services (consultations,
--     procedures, laboratory, imaging, and medicines from the pharmacy's stock).
--   * Patients with a medical record number and their insurance (a plan of an
--     insurer: the patient's co-payment as a percentage with a cap per visit,
--     kinds of service not covered, services that need prior approval).
--   * Appointments by practitioner, the visit (encounter) with its clinical
--     notes kept to clinical staff, the services given, and billing: the
--     patient's share paid at the desk, the insurer's share invoiced as a claim.
--   * Claims submitted to insurers, remittances paid, and rejections written off.
-- =============================================================================

CREATE SCHEMA hc;

ALTER TABLE fin.journals DROP CONSTRAINT journals_type_check;
ALTER TABLE fin.journals ADD CONSTRAINT journals_type_check CHECK (type IN ('manual','opening','sales_invoice','sales_credit',
  'purchase_invoice','purchase_credit','receipt','payment','write_off','vat_return','tax_provision','closing','reversal',
  'inventory','goods_receipt','delivery','payroll','payroll_payment','gratuity','bank','depreciation','asset_disposal',
  'timesheet','production','maintenance','fuel','expense_claim','expense_payment','contract','lease','pos','hotel','clinic'));

CREATE TABLE hc.clinics (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  licence_no text,
  self_pay_party_id uuid NOT NULL,                    -- the account for what patients pay themselves
  warehouse_id uuid,                                  -- the pharmacy's stock
  cash_account_id uuid NOT NULL,
  card_account_id uuid NOT NULL,
  acting_user_id uuid NOT NULL,                       -- invoices and receipts are made in this person's name
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, self_pay_party_id) REFERENCES mdm.parties(tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES inv.warehouses(tenant_id, id),
  FOREIGN KEY (tenant_id, cash_account_id) REFERENCES fin.accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, card_account_id) REFERENCES fin.accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, acting_user_id) REFERENCES iam.users(tenant_id, id)
);

CREATE TABLE hc.practitioners (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id uuid NOT NULL,
  name text NOT NULL,
  specialty text NOT NULL,
  licence_no text,
  slot_minutes int NOT NULL DEFAULT 15 CHECK (slot_minutes BETWEEN 5 AND 240),
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, clinic_id) REFERENCES hc.clinics(tenant_id, id)
);

CREATE TABLE hc.services (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id uuid NOT NULL,
  code text NOT NULL,                                 -- e.g. the CPT code, or the clinic's own
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('consultation','procedure','lab','imaging','drug','other')),
  price numeric(20,3) NOT NULL CHECK (price >= 0),    -- before tax
  tax_code text NOT NULL,
  item_id uuid,                                       -- medicines: the stock item
  needs_approval boolean NOT NULL DEFAULT false,      -- insurers must approve it first
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, clinic_id, code),
  FOREIGN KEY (tenant_id, clinic_id) REFERENCES hc.clinics(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES mdm.items(tenant_id, id)
);

CREATE TABLE hc.plans (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  payer_id uuid NOT NULL,                             -- the insurer (or third-party administrator)
  name text NOT NULL,
  copay_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (copay_pct >= 0 AND copay_pct <= 100),
  copay_max numeric(20,3) CHECK (copay_max >= 0),     -- the most a patient pays a visit; null for no cap
  excluded_kinds text[] NOT NULL DEFAULT '{}',        -- kinds of service the plan does not cover
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, payer_id) REFERENCES mdm.parties(tenant_id, id)
);

CREATE TABLE hc.patients (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  mrn text NOT NULL,                                  -- medical record number
  name text NOT NULL,
  birth_date date,
  gender text CHECK (gender IN ('female','male','other')),
  phone text,
  email text,
  national_id text,
  plan_id uuid,
  policy_no text,
  policy_expiry date,
  allergies text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, mrn),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES hc.plans(tenant_id, id)
);
CREATE INDEX ON hc.patients (tenant_id, company_id, lower(name));

CREATE TABLE hc.appointments (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  date date NOT NULL,
  start_time time NOT NULL,
  minutes int NOT NULL CHECK (minutes BETWEEN 5 AND 480),
  reason text,
  status text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','arrived','completed','cancelled','no_show')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, clinic_id) REFERENCES hc.clinics(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES hc.patients(tenant_id, id),
  FOREIGN KEY (tenant_id, practitioner_id) REFERENCES hc.practitioners(tenant_id, id)
);
CREATE INDEX ON hc.appointments (tenant_id, practitioner_id, date);

CREATE TABLE hc.encounters (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id uuid NOT NULL,
  no int NOT NULL,
  patient_id uuid NOT NULL,
  practitioner_id uuid NOT NULL,
  appointment_id uuid,
  date date NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','billed','cancelled')),
  complaint text,                                     -- clinical: seen only with hc.clinical
  diagnoses jsonb NOT NULL DEFAULT '[]',              -- [{code, description}] (ICD-10)
  notes text,
  vitals jsonb NOT NULL DEFAULT '{}',
  plan_id uuid,                                       -- the insurance that applied when billed
  patient_invoice_id uuid,
  insurer_invoice_id uuid,
  patient_share numeric(20,3),
  insurer_share numeric(20,3),
  billed_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, clinic_id, no),
  FOREIGN KEY (tenant_id, clinic_id) REFERENCES hc.clinics(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES hc.patients(tenant_id, id),
  FOREIGN KEY (tenant_id, practitioner_id) REFERENCES hc.practitioners(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES hc.appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES hc.plans(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_invoice_id) REFERENCES fin.invoices(tenant_id, id),
  FOREIGN KEY (tenant_id, insurer_invoice_id) REFERENCES fin.invoices(tenant_id, id)
);
CREATE UNIQUE INDEX encounters_one_per_appointment ON hc.encounters (tenant_id, appointment_id) WHERE appointment_id IS NOT NULL AND status <> 'cancelled';

CREATE TABLE hc.encounter_lines (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  encounter_id uuid NOT NULL,
  service_id uuid NOT NULL,
  qty numeric(20,4) NOT NULL CHECK (qty > 0),
  price numeric(20,3) NOT NULL,
  approval_no text,
  covered boolean,                                    -- set when billed
  patient_net numeric(20,3),
  insurer_net numeric(20,3),
  cost numeric(20,3) NOT NULL DEFAULT 0,              -- medicines: their cost from stock
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, encounter_id) REFERENCES hc.encounters(tenant_id, id),
  FOREIGN KEY (tenant_id, service_id) REFERENCES hc.services(tenant_id, id)
);

CREATE TABLE hc.claims (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  no text NOT NULL,
  encounter_id uuid NOT NULL,
  payer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  amount numeric(20,3) NOT NULL,
  paid numeric(20,3) NOT NULL DEFAULT 0,
  rejected numeric(20,3) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','partly_paid','paid','rejected','settled')),
  submitted_on date,
  batch_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, no),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, encounter_id) REFERENCES hc.encounters(tenant_id, id),
  FOREIGN KEY (tenant_id, payer_id) REFERENCES mdm.parties(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES fin.invoices(tenant_id, id)
);

CREATE TABLE hc.remittances (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id uuid NOT NULL,
  date date NOT NULL,
  paid numeric(20,3) NOT NULL DEFAULT 0,
  rejected numeric(20,3) NOT NULL DEFAULT 0,
  reason text,
  payment_id uuid,
  credit_id uuid,                                     -- the credit note writing off what was rejected
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, claim_id) REFERENCES hc.claims(tenant_id, id),
  FOREIGN KEY (tenant_id, payment_id) REFERENCES fin.payments(tenant_id, id),
  FOREIGN KEY (tenant_id, credit_id) REFERENCES fin.invoices(tenant_id, id)
);

-- --- Security --------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hc.clinics','hc.practitioners','hc.services','hc.plans','hc.patients','hc.appointments','hc.encounters','hc.encounter_lines','hc.claims','hc.remittances']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = app.tenant()) WITH CHECK (tenant_id = app.tenant())', t);
    EXECUTE format('CREATE TRIGGER audit_capture AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', t);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA hc TO baats_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA hc TO baats_app;

INSERT INTO ref.permissions (code, engine, description) VALUES
  ('hc.manage','hc','Set up clinics, practitioners, the price list and insurance plans'),
  ('hc.frontdesk','hc','Register patients, book appointments, open visits and take payment'),
  ('hc.clinical','hc','Read and write clinical notes, diagnoses and vital signs'),
  ('hc.claims','hc','Submit insurance claims and record remittances and rejections');
