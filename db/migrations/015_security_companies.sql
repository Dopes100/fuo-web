-- FUO Rides · 015 FUO VIP Escort is for registered security companies only.
-- A security company registers with its PSIRA (Private Security Industry Regulatory Authority) licence,
-- FUO checks and approves it, the company loads its escort vehicles (fleet) and confirms which drivers work for it.
-- A driver gets VIP Escort trips only when ALL of these hold (see modules/escort/service.ts):
--   company approved and its PSIRA licence not expired · driver confirmed by that company ·
--   driver's own PSIRA security-officer certificate approved and not expired · driver's active vehicle is in that company's fleet.
CREATE TABLE security_companies (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id         uuid NOT NULL REFERENCES users(id),
  name             text NOT NULL,
  reg_no           text NOT NULL,                 -- company registration (CIPC) number
  psira_no         text NOT NULL UNIQUE,          -- PSIRA business registration number
  psira_expires_on date NOT NULL,
  licence_key      text,                          -- uploaded PSIRA certificate (purpose 'company_document')
  phone            text,
  email            text,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','suspended')),
  reviewed_by      uuid REFERENCES users(id),
  reviewed_at      timestamptz,
  note             text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER security_companies_touch BEFORE UPDATE ON security_companies FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX security_companies_owner_idx ON security_companies (owner_id);

-- The company's escort vehicles. A driver can only register an escort vehicle whose plate is in their company's fleet.
CREATE TABLE escort_fleet (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES security_companies(id) ON DELETE CASCADE,
  plate      text NOT NULL UNIQUE,
  make_model text NOT NULL,
  colour     text NOT NULL,
  seats      int  NOT NULL DEFAULT 4 CHECK (seats BETWEEN 1 AND 16),
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE driver_profiles
  ADD COLUMN escort_company_id uuid REFERENCES security_companies(id),
  ADD COLUMN escort_status text NOT NULL DEFAULT 'none' CHECK (escort_status IN ('none','requested','approved','rejected','removed')),
  ADD COLUMN psira_officer_no text;

ALTER TABLE driver_documents DROP CONSTRAINT driver_documents_kind_check;
ALTER TABLE driver_documents ADD CONSTRAINT driver_documents_kind_check CHECK (kind IN
  ('licence','pdp','vehicle_registration','roadworthy','insurance','bank_confirmation','id_document','police_clearance','psira_officer'));

ALTER TABLE uploads DROP CONSTRAINT uploads_purpose_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_purpose_check CHECK (purpose IN
  ('driver_document','id_document','selfie','recording','lost_item_photo','ticket_attachment','dmc_photo','parcel_photo','company_document'));
