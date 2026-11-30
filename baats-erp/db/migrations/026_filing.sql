-- =============================================================================
-- Phase 6o: filing with tax authorities.
--   * A connection per company and authority: HMRC (UK, Making Tax Digital for
--     VAT), the FBR (Pakistan, digital invoicing) and the IRP (India, e-invoice
--     registration). Credentials and tokens are sealed with the server key.
--   * Every submission is kept with what was sent and what the authority said,
--     and cannot be changed or deleted.
--   * A VAT return filed through MTD keeps HMRC's period key and receipt; an
--     e-invoice registered with the FBR or the IRP keeps the authority's QR code.
-- =============================================================================

CREATE TABLE fin.tax_connections (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  authority text NOT NULL CHECK (authority IN ('hmrc','fbr','irp')),
  environment text NOT NULL CHECK (environment IN ('sandbox','production','standin')),
  identifier text NOT NULL,                            -- VAT registration number, NTN or GSTIN
  settings jsonb NOT NULL DEFAULT '{}',                -- client id, user name, IRP public key: nothing secret
  secret_sealed text,                                  -- client secret, password or API token, as sealed JSON
  access_sealed text,                                  -- access and refresh tokens, or the IRP session key
  access_expires timestamptz,
  oauth_state text,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','connected','retired')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  connected_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id)
);
CREATE UNIQUE INDEX tax_connections_one_live ON fin.tax_connections (tenant_id, company_id, authority) WHERE status <> 'retired';

CREATE TABLE fin.tax_submissions (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  authority text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('vat_return','einvoice')),
  reference text NOT NULL,                             -- the period key, or the document number
  vat_return_id uuid,
  einvoice_id uuid,
  request jsonb NOT NULL,
  response jsonb,
  http_status int,
  status text NOT NULL CHECK (status IN ('accepted','rejected')),
  receipt text,                                        -- HMRC form bundle number, FBR invoice number or IRN
  submitted_by uuid,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES fin.tax_connections(tenant_id, id)
);
CREATE INDEX ON fin.tax_submissions (tenant_id, company_id, submitted_at DESC);
CREATE FUNCTION fin.tax_submissions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'submissions to a tax authority are kept as sent; they cannot be changed or deleted';
END $$;
CREATE TRIGGER tax_submissions_guard BEFORE UPDATE OR DELETE ON fin.tax_submissions FOR EACH ROW EXECUTE FUNCTION fin.tax_submissions_guard();

ALTER TABLE fin.vat_returns
  ADD COLUMN period_key text,
  ADD COLUMN submission_id uuid,
  ADD FOREIGN KEY (tenant_id, submission_id) REFERENCES fin.tax_submissions(tenant_id, id);

ALTER TABLE fin.einvoices ADD COLUMN authority_qr text;

CREATE OR REPLACE FUNCTION fin.einvoices_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'e-invoices are kept; they cannot be deleted'; END IF;
  IF NEW.xml <> OLD.xml OR NEW.uuid <> OLD.uuid OR NEW.invoice_id <> OLD.invoice_id
     OR NEW.counter IS DISTINCT FROM OLD.counter OR NEW.invoice_hash IS DISTINCT FROM OLD.invoice_hash
     OR NEW.previous_hash IS DISTINCT FROM OLD.previous_hash OR NEW.qr IS DISTINCT FROM OLD.qr
     OR NEW.stamped <> OLD.stamped OR NEW.device_id IS DISTINCT FROM OLD.device_id
     OR (OLD.cleared_xml IS NOT NULL AND NEW.cleared_xml IS DISTINCT FROM OLD.cleared_xml)
     OR (OLD.authority_qr IS NOT NULL AND NEW.authority_qr IS DISTINCT FROM OLD.authority_qr) THEN
    RAISE EXCEPTION 'an issued e-invoice cannot change; issue a credit note';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fin.tax_connections','fin.tax_submissions'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = app.tenant()) WITH CHECK (tenant_id = app.tenant())', t);
  END LOOP;
  CREATE TRIGGER audit_capture AFTER INSERT OR UPDATE OR DELETE ON fin.tax_connections FOR EACH ROW EXECUTE FUNCTION audit.capture();
END $$;

GRANT SELECT, INSERT, UPDATE ON fin.tax_connections TO baats_app;
GRANT SELECT, INSERT ON fin.tax_submissions TO baats_app;
