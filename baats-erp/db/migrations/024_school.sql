-- =============================================================================
-- Phase 6m: schools.
--   * Schools with academic years, terms and classes, families and their
--     students, enrolment in a class each year, and daily attendance.
--   * A fee plan per grade (tuition and other fees each term), optional services
--     a student takes (transport, activities), sibling discounts and scholarships.
--   * Term billing: one tax invoice a student into fees received in advance,
--     earned day by day over the term; collections from families; withdrawals
--     with the unused part of the term credited; fee defaulters and reports.
-- =============================================================================

CREATE SCHEMA sch;

ALTER TABLE fin.journals DROP CONSTRAINT journals_type_check;
ALTER TABLE fin.journals ADD CONSTRAINT journals_type_check CHECK (type IN ('manual','opening','sales_invoice','sales_credit',
  'purchase_invoice','purchase_credit','receipt','payment','write_off','vat_return','tax_provision','closing','reversal',
  'inventory','goods_receipt','delivery','payroll','payroll_payment','gratuity','bank','depreciation','asset_disposal',
  'timesheet','production','maintenance','fuel','expense_claim','expense_payment','contract','lease','pos','hotel','clinic','school'));

CREATE TABLE sch.schools (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  licence_no text,
  parents_party_id uuid NOT NULL,                     -- the account families pay on (unless a sponsor pays)
  sibling_pcts numeric(5,2)[] NOT NULL DEFAULT '{0,10,15}', -- discount for the 1st, 2nd, 3rd (and later) child
  cash_account_id uuid NOT NULL,
  card_account_id uuid NOT NULL,
  acting_user_id uuid NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, parents_party_id) REFERENCES mdm.parties(tenant_id, id),
  FOREIGN KEY (tenant_id, cash_account_id) REFERENCES fin.accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, card_account_id) REFERENCES fin.accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, acting_user_id) REFERENCES iam.users(tenant_id, id)
);

CREATE TABLE sch.years (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  code text NOT NULL,                                 -- e.g. 2026-27
  start_date date NOT NULL,
  end_date date NOT NULL CHECK (end_date > start_date),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, school_id, code),
  FOREIGN KEY (tenant_id, school_id) REFERENCES sch.schools(tenant_id, id)
);

CREATE TABLE sch.terms (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  year_id uuid NOT NULL,
  no int NOT NULL,
  name text NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL CHECK (end_date >= start_date),
  due_date date NOT NULL,
  billed_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, year_id, no),
  FOREIGN KEY (tenant_id, year_id) REFERENCES sch.years(tenant_id, id)
);

CREATE TABLE sch.classes (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  year_id uuid NOT NULL,
  grade text NOT NULL,                                -- e.g. KG1, G1 ... G12
  name text NOT NULL,                                 -- e.g. G1-A
  capacity int NOT NULL DEFAULT 25 CHECK (capacity > 0),
  teacher text,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, year_id, name),
  FOREIGN KEY (tenant_id, year_id) REFERENCES sch.years(tenant_id, id)
);

CREATE TABLE sch.fee_items (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('tuition','transport','activity','books','uniform','other')),
  tax_code text NOT NULL,
  sibling_discount boolean NOT NULL DEFAULT false,    -- the sibling discount applies to it
  scholarship boolean NOT NULL DEFAULT false,         -- scholarships apply to it
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, school_id, code),
  FOREIGN KEY (tenant_id, school_id) REFERENCES sch.schools(tenant_id, id)
);

-- What each grade pays each term (before tax).
CREATE TABLE sch.fee_plans (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  year_id uuid NOT NULL,
  grade text NOT NULL,
  fee_item_id uuid NOT NULL,
  amount numeric(20,3) NOT NULL CHECK (amount >= 0),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, year_id, grade, fee_item_id),
  FOREIGN KEY (tenant_id, year_id) REFERENCES sch.years(tenant_id, id),
  FOREIGN KEY (tenant_id, fee_item_id) REFERENCES sch.fee_items(tenant_id, id)
);

CREATE TABLE sch.families (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  guardian text NOT NULL,
  phone text,
  email text,
  payer_party_id uuid,                                -- a sponsor (employer) paying the fees; null for the parents
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, school_id, code),
  FOREIGN KEY (tenant_id, school_id) REFERENCES sch.schools(tenant_id, id),
  FOREIGN KEY (tenant_id, payer_party_id) REFERENCES mdm.parties(tenant_id, id)
);

CREATE TABLE sch.students (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  family_id uuid NOT NULL,
  student_no text NOT NULL,
  name text NOT NULL,
  birth_date date NOT NULL,
  gender text CHECK (gender IN ('female','male')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','withdrawn','graduated')),
  joined_on date NOT NULL,
  left_on date,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, school_id, student_no),
  FOREIGN KEY (tenant_id, school_id) REFERENCES sch.schools(tenant_id, id),
  FOREIGN KEY (tenant_id, family_id) REFERENCES sch.families(tenant_id, id)
);

CREATE TABLE sch.enrolments (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL,
  year_id uuid NOT NULL,
  class_id uuid NOT NULL,
  scholarship_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (scholarship_pct >= 0 AND scholarship_pct <= 100),
  scholarship_reason text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','withdrawn')),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, student_id, year_id),
  FOREIGN KEY (tenant_id, student_id) REFERENCES sch.students(tenant_id, id),
  FOREIGN KEY (tenant_id, year_id) REFERENCES sch.years(tenant_id, id),
  FOREIGN KEY (tenant_id, class_id) REFERENCES sch.classes(tenant_id, id)
);

-- Optional services a student takes for the year (transport, activities), at a price each term.
CREATE TABLE sch.services (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrolment_id uuid NOT NULL,
  fee_item_id uuid NOT NULL,
  amount numeric(20,3) NOT NULL CHECK (amount >= 0),
  from_term int NOT NULL DEFAULT 1,
  to_term int,
  note text,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, enrolment_id) REFERENCES sch.enrolments(tenant_id, id),
  FOREIGN KEY (tenant_id, fee_item_id) REFERENCES sch.fee_items(tenant_id, id)
);

-- A student's bill for a term: one tax invoice, its lines into fees received in advance.
CREATE TABLE sch.term_bills (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  term_id uuid NOT NULL,
  enrolment_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  from_date date NOT NULL,                            -- earned from (the term's start, or the day a late joiner started)
  net numeric(20,3) NOT NULL,                         -- before tax, after discounts
  sibling_discount numeric(20,3) NOT NULL DEFAULT 0,
  scholarship numeric(20,3) NOT NULL DEFAULT 0,
  credited numeric(20,3) NOT NULL DEFAULT 0,          -- before tax, credited on withdrawal
  credit_id uuid,
  status text NOT NULL DEFAULT 'billed' CHECK (status IN ('billed','credited')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, term_id, enrolment_id),
  FOREIGN KEY (tenant_id, term_id) REFERENCES sch.terms(tenant_id, id),
  FOREIGN KEY (tenant_id, enrolment_id) REFERENCES sch.enrolments(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES fin.invoices(tenant_id, id),
  FOREIGN KEY (tenant_id, credit_id) REFERENCES fin.invoices(tenant_id, id)
);

-- Each kind's net on a bill, and how much of it has been earned so far.
CREATE TABLE sch.bill_lines (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  term_bill_id uuid NOT NULL,
  fee_item_id uuid NOT NULL,
  gross_fee numeric(20,3) NOT NULL,                   -- before discounts and tax
  sibling_discount numeric(20,3) NOT NULL DEFAULT 0,
  scholarship numeric(20,3) NOT NULL DEFAULT 0,
  net numeric(20,3) NOT NULL,
  credited numeric(20,3) NOT NULL DEFAULT 0,
  earned numeric(20,3) NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, term_bill_id) REFERENCES sch.term_bills(tenant_id, id),
  FOREIGN KEY (tenant_id, fee_item_id) REFERENCES sch.fee_items(tenant_id, id)
);

-- Fees earned up to a date (one journal a run).
CREATE TABLE sch.earning_runs (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL,
  through date NOT NULL,
  amount numeric(20,3) NOT NULL,
  journal_id uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES sch.schools(tenant_id, id),
  FOREIGN KEY (tenant_id, journal_id) REFERENCES fin.journals(tenant_id, id)
);

CREATE TABLE sch.attendance (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id uuid NOT NULL,
  student_id uuid NOT NULL,
  date date NOT NULL,
  status text NOT NULL CHECK (status IN ('present','absent','late','excused')),
  note text,
  recorded_by uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, student_id, date),
  FOREIGN KEY (tenant_id, class_id) REFERENCES sch.classes(tenant_id, id),
  FOREIGN KEY (tenant_id, student_id) REFERENCES sch.students(tenant_id, id)
);

-- --- Security --------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sch.schools','sch.years','sch.terms','sch.classes','sch.fee_items','sch.fee_plans','sch.families','sch.students','sch.enrolments',
    'sch.services','sch.term_bills','sch.bill_lines','sch.earning_runs','sch.attendance']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = app.tenant()) WITH CHECK (tenant_id = app.tenant())', t);
    EXECUTE format('CREATE TRIGGER audit_capture AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', t);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA sch TO baats_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sch TO baats_app;

INSERT INTO ref.permissions (code, engine, description) VALUES
  ('sch.manage','sch','Set up schools, years, terms, classes and the fee plan'),
  ('sch.registrar','sch','Register families and students, enrol them, give scholarships and withdraw them'),
  ('sch.fees','sch','Bill terms, earn fees, take fee payments and see what families owe'),
  ('sch.teacher','sch','Take attendance for classes');
