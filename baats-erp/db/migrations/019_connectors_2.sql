-- =============================================================================
-- Phase 6h: more connectors.
--   * Card payments through PayTabs and Network International (N-Genius) as well
--     as Stripe; each gateway's own settings (profile, region, outlet).
--   * Online store orders from Shopify and WooCommerce into sales orders, with
--     the payment taken in the store recorded as the customer's advance.
--   * E-signature: documents sent to one or more people in turn, signed on a
--     BAATS page, with a signature certificate kept beside the document.
--   * OAuth 2.0 for other applications: authorization code with PKCE, refresh
--     tokens, and scopes by module, on top of the user's own roles.
-- =============================================================================

-- --- Payment gateways ---------------------------------------------------------------------
ALTER TABLE int.payment_gateways DROP CONSTRAINT payment_gateways_provider_check;
ALTER TABLE int.payment_gateways ADD CONSTRAINT payment_gateways_provider_check CHECK (provider IN ('stripe','paytabs','ngenius'));
ALTER TABLE int.payment_gateways ADD COLUMN settings jsonb NOT NULL DEFAULT '{}';

-- --- Online stores ------------------------------------------------------------------------
CREATE TABLE int.shop_connections (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('shopify','woocommerce')),
  name text NOT NULL,
  shop_url text NOT NULL,
  customer_id uuid NOT NULL,                          -- orders from buyers who are not customers in BAATS go to this customer
  warehouse_id uuid,                                  -- where goods ship from
  tax_code text NOT NULL,                             -- the tax code of the store's taxed lines
  shipping_account text,                              -- revenue account for shipping charged (default revenue if empty)
  clearing_account_id uuid NOT NULL,                  -- payments taken by the store, until its payout reaches the bank
  acting_user_id uuid NOT NULL,                       -- orders are made in this person's name, with their roles
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES fin.companies(tenant_id, unit_id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES mdm.parties(tenant_id, id),
  FOREIGN KEY (tenant_id, clearing_account_id) REFERENCES fin.accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, acting_user_id) REFERENCES iam.users(tenant_id, id)
);
CREATE TABLE int.shop_secrets (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  connection_id uuid PRIMARY KEY,
  sealed_secret text NOT NULL,
  FOREIGN KEY (tenant_id, connection_id) REFERENCES int.shop_connections(tenant_id, id) ON DELETE CASCADE
);
CREATE TABLE int.shop_orders (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  external_id text NOT NULL,
  external_no text NOT NULL,
  status text NOT NULL CHECK (status IN ('needs_attention','imported','fulfilled','cancelled')),
  paid boolean NOT NULL DEFAULT false,
  total numeric(20,3) NOT NULL,
  currency char(3) NOT NULL,
  buyer text,
  order_id uuid,                                      -- sal.orders
  receipt_id uuid,                                    -- fin.payments: the store's payment, as an advance
  invoice_id uuid,
  problem text,                                       -- why it could not be imported
  warning text,                                       -- imported, but something to check
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (connection_id, external_id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES int.shop_connections(tenant_id, id)
);

-- --- E-signature --------------------------------------------------------------------------
CREATE TABLE dms.signature_requests (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL,
  version int NOT NULL,                               -- the version signed; a later version is not
  sha256 text NOT NULL,
  title text NOT NULL,
  message text,
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','completed','declined','cancelled','expired')),
  expires_at timestamptz NOT NULL,
  certificate_document_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES dms.documents(tenant_id, id)
);
CREATE TABLE dms.signature_signers (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL,
  position int NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  token_hash text UNIQUE,                             -- sha256 of the signing link's token; cleared when signed
  status text NOT NULL CHECK (status IN ('waiting','pending','signed','declined')),
  typed_name text,
  signed_at timestamptz,
  ip text,
  user_agent text,
  decline_reason text,
  viewed_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (request_id, position),
  FOREIGN KEY (tenant_id, request_id) REFERENCES dms.signature_requests(tenant_id, id)
);

-- --- OAuth 2.0 ----------------------------------------------------------------------------
CREATE TABLE iam.oauth_clients (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id text NOT NULL UNIQUE,                     -- "<tenant>.oc_<random>"
  name text NOT NULL,
  redirect_uris text[] NOT NULL,
  scopes text[] NOT NULL,                             -- the most the app may ask for
  confidential boolean NOT NULL,                      -- has a secret (a server), or not (a phone or browser app, PKCE only)
  secret_hash text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (tenant_id, id)
);
CREATE TABLE iam.oauth_codes (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  code_hash text PRIMARY KEY,
  client_id uuid NOT NULL,
  user_id uuid NOT NULL,
  redirect_uri text NOT NULL,
  scopes text[] NOT NULL,
  code_challenge text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  token_id uuid,
  FOREIGN KEY (tenant_id, client_id) REFERENCES iam.oauth_clients(tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES iam.users(tenant_id, id)
);
CREATE TABLE iam.oauth_tokens (
  tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  user_id uuid NOT NULL,
  scopes text[] NOT NULL,
  access_hash text NOT NULL UNIQUE,
  refresh_hash text UNIQUE,
  access_expires_at timestamptz NOT NULL,
  refresh_expires_at timestamptz,
  revoked_at timestamptz,
  replaced_by uuid,                                   -- a refresh gives a new pair; reusing an old refresh token revokes the line
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES iam.oauth_clients(tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES iam.users(tenant_id, id)
);

-- --- Security --------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['int.shop_connections','int.shop_secrets','int.shop_orders','dms.signature_requests','dms.signature_signers',
                           'iam.oauth_clients','iam.oauth_codes','iam.oauth_tokens']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = app.tenant()) WITH CHECK (tenant_id = app.tenant())', t);
  END LOOP;
  -- Settings, orders and signatures are audited; sealed secrets, codes and tokens are not.
  FOREACH t IN ARRAY ARRAY['int.shop_connections','int.shop_orders','dms.signature_requests','dms.signature_signers','iam.oauth_clients']
  LOOP
    EXECUTE format('CREATE TRIGGER audit_capture AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.capture()', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA int TO baats_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON dms.signature_requests, dms.signature_signers, iam.oauth_clients, iam.oauth_codes, iam.oauth_tokens TO baats_app;

INSERT INTO ref.permissions (code, engine, description) VALUES
  ('int.shop.manage','int','Connect online stores (Shopify, WooCommerce) and deal with the orders they send'),
  ('dms.sign.send','dms','Send documents for electronic signature and follow the signatures'),
  ('iam.oauth.manage','iam','Register other applications that may sign people in with OAuth');

