-- Rider registration, identity verification and FUO Women eligibility.
--  * "Tell us about yourself": first / middle / last name, date of birth, gender, country (phone and email already exist).
--  * Account state is derived on the server from these columns (see modules/identity/state.ts):
--      profile_incomplete, mobile_verification_pending, identity_unverified, verification_in_progress,
--      pending_manual_review, identity_verified, reverification_required, account_suspended.
--  * No raw biometrics are stored: a verification session keeps only the provider, the outcome and references.
--    Selfie and ID document uploads are deleted once a decision is made.
--  * FUO Women: eligibility comes from verified ID data or a confidential staff review, never from a face.

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_gender_check;
ALTER TABLE users ADD CONSTRAINT users_gender_check
  CHECK (gender IN ('female','male','non_binary','self_describe','other','undisclosed'));

ALTER TABLE users
  ADD COLUMN first_name           text,
  ADD COLUMN middle_name          text,
  ADD COLUMN last_name            text,
  ADD COLUMN date_of_birth        date,
  ADD COLUMN country              char(2),
  ADD COLUMN gender_description   text,           -- only when gender = 'self_describe'; never shown to drivers
  ADD COLUMN profile_completed_at timestamptz,
  ADD COLUMN phone_verified_at    timestamptz,
  ADD COLUMN identity_status      text NOT NULL DEFAULT 'unverified'
    CHECK (identity_status IN ('unverified','in_progress','manual_review','verified','reverify_required')),
  ADD COLUMN identity_verified_at timestamptz,
  ADD COLUMN women_eligibility    text NOT NULL DEFAULT 'none'
    CHECK (women_eligibility IN ('none','eligible','under_review','not_eligible')),
  ADD COLUMN gender_changes       int NOT NULL DEFAULT 0,
  ADD COLUMN promo_hold           boolean NOT NULL DEFAULT false;   -- same ID found on another account: promos paused until reviewed

-- Existing accounts: phone numbers were confirmed with an SMS code before the account was created.
UPDATE users SET phone_verified_at = created_at WHERE phone IS NOT NULL;
UPDATE users SET identity_status = 'verified', identity_verified_at = created_at WHERE id_verified;
UPDATE users SET women_eligibility = 'eligible' WHERE id_verified AND gender_verified AND gender = 'female';
-- Accounts made before this screen existed keep working; their names are split once.
UPDATE users SET profile_completed_at = created_at,
  first_name = nullif(split_part(full_name, ' ', 1), ''),
  last_name = nullif(regexp_replace(full_name, '^\S+\s*', ''), '')
WHERE coalesce(full_name, '') <> '' AND deleted_at IS NULL;

-- A verification attempt (live selfie + liveness + ID). Only outcomes and provider references, no images or face data.
CREATE TABLE verification_sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider      text NOT NULL,
  mode          text NOT NULL CHECK (mode IN ('capture','sdk','assisted')),
  status        text NOT NULL DEFAULT 'started' CHECK (status IN ('started','submitted','passed','failed','review','expired','requested')),
  liveness      text CHECK (liveness IN ('passed','failed','simulated','not_run')),
  document_id   uuid REFERENCES identity_documents(id),
  ticket_id     uuid REFERENCES support_tickets(id),
  reference     text,
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
CREATE INDEX verification_sessions_user_idx ON verification_sessions (user_id, created_at DESC);

ALTER TABLE identity_documents ADD COLUMN media_deleted_at timestamptz;

-- Confidential FUO Women reviews: appeals, and respectful gender corrections through Support.
CREATE TABLE women_reviews (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('appeal','gender_correction')),
  requested_gender text CHECK (requested_gender IN ('female','male','non_binary','self_describe','undisclosed')),
  note            text,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open','approved','declined','withdrawn')),
  decided_by      uuid REFERENCES users(id),
  decided_at      timestamptz,
  decision_note   text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX women_reviews_one_open ON women_reviews (user_id) WHERE status = 'open';

-- New-device sign-in: each app install sends a random id; an unknown install needs an SMS code.
ALTER TABLE devices ADD COLUMN install_id text;
CREATE UNIQUE INDEX devices_user_install_idx ON devices (user_id, install_id) WHERE install_id IS NOT NULL;

ALTER TABLE support_tickets DROP CONSTRAINT IF EXISTS support_tickets_category_check;
ALTER TABLE support_tickets ADD CONSTRAINT support_tickets_category_check
  CHECK (category IN ('lost','found','fare','dispute','safety','driver','rider','damage','acct','payout','privacy','other','verification'));

INSERT INTO platform_settings (key, value) VALUES
  ('rider_verification', '{"required": true, "minAge": 18}'),
  ('women_service_countries', '["ZA"]')
ON CONFLICT (key) DO NOTHING;
