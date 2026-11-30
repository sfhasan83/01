-- =============================================================================
-- Phase 6n: Gulf compliance.
--   * ZATCA phase 2 (Saudi Arabia): e-invoicing units (EGS) onboarded with
--     ZATCA (a key, a signing request, the compliance certificate, the
--     compliance checks and the production certificate), invoices stamped with
--     an XAdES signature, standard invoices cleared and simplified ones
--     reported, with ZATCA's answer kept.
--   * Wage protection files for Oman, Qatar, Bahrain and Kuwait: the employee's
--     identity document and visa on the contract.
--   * The company's name in Arabic, for bilingual invoices.
-- =============================================================================

CREATE TABLE fin.zatca_devices (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  name text NOT NULL,                                 -- the common name in the certificate
  serial text NOT NULL,                               -- 1-maker|2-model|3-serial
  environment text NOT NULL CHECK (environment IN ('sandbox','simulation','production','standin')),
  branch text NOT NULL,
  industry text NOT NULL,
  invoice_types text NOT NULL DEFAULT '1100',          -- standard (1) and simplified (1) invoices
  private_key_sealed text NOT NULL,                    -- the unit's secp256k1 key, sealed with the server key
  csr text NOT NULL,                                   -- PEM
  compliance_request_id text,
  compliance_certificate text,                         -- base64 DER
  compliance_secret_sealed text,
  checks jsonb NOT NULL DEFAULT '[]',                  -- the compliance invoices sent and what ZATCA said
  production_request_id text,
  production_certificate text,
  production_secret_sealed text,
  certificate_expires timestamptz,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','compliance','checked','active','retired')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id)
);
-- One unit in use per company keeps one unbroken invoice chain.
CREATE UNIQUE INDEX zatca_devices_one_live ON fin.zatca_devices (tenant_id, company_id) WHERE status <> 'retired';

ALTER TABLE fin.einvoices
  ADD COLUMN device_id uuid,
  ADD COLUMN stamped boolean NOT NULL DEFAULT false,
  ADD COLUMN submission text CHECK (submission IN ('clearance','reporting')),
  ADD COLUMN zatca_status text CHECK (zatca_status IN ('pending','cleared','reported','rejected')),
  ADD COLUMN zatca_response jsonb,
  ADD COLUMN cleared_xml text,
  ADD COLUMN submitted_at timestamptz,
  ADD COLUMN attempts int NOT NULL DEFAULT 0,
  ADD FOREIGN KEY (tenant_id, device_id) REFERENCES fin.zatca_devices(tenant_id, id);

CREATE OR REPLACE FUNCTION fin.einvoices_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'e-invoices are kept; they cannot be deleted'; END IF;
  IF NEW.xml <> OLD.xml OR NEW.uuid <> OLD.uuid OR NEW.invoice_id <> OLD.invoice_id
     OR NEW.counter IS DISTINCT FROM OLD.counter OR NEW.invoice_hash IS DISTINCT FROM OLD.invoice_hash
     OR NEW.previous_hash IS DISTINCT FROM OLD.previous_hash OR NEW.qr IS DISTINCT FROM OLD.qr
     OR NEW.stamped <> OLD.stamped OR NEW.device_id IS DISTINCT FROM OLD.device_id
     OR (OLD.cleared_xml IS NOT NULL AND NEW.cleared_xml IS DISTINCT FROM OLD.cleared_xml) THEN
    RAISE EXCEPTION 'an issued e-invoice cannot change; issue a credit note';
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE fin.companies ADD COLUMN legal_name_ar text;

-- Wage protection outside the UAE: the identity document the bank and the ministry know the employee by.
ALTER TABLE hr.contracts
  ADD COLUMN id_type text CHECK (id_type IN ('civil_id','passport','qid','cpr')),
  ADD COLUMN id_number text,
  ADD COLUMN visa_id text;

DO $$
BEGIN
  ALTER TABLE fin.zatca_devices ENABLE ROW LEVEL SECURITY;
  ALTER TABLE fin.zatca_devices FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON fin.zatca_devices USING (tenant_id = app.tenant()) WITH CHECK (tenant_id = app.tenant());
  CREATE TRIGGER audit_capture AFTER INSERT OR UPDATE OR DELETE ON fin.zatca_devices FOR EACH ROW EXECUTE FUNCTION audit.capture();
END $$;

GRANT SELECT, INSERT, UPDATE ON fin.zatca_devices TO baats_app;
