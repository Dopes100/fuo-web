-- FUO Rides · 010 the features that completed the prototype on the server:
-- uploads, help desk and lost items, Drive My Car, split-fare charging, masked calls, flights,
-- identity verification, driver bank details, chat translation, devices for push, consents and retention.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------- File uploads (documents, selfies, recordings, photos) ----------
CREATE TABLE uploads (
  key          text PRIMARY KEY,                -- storage object key, e.g. driver_document/<user>/<uuid>.jpg
  owner_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose      text NOT NULL CHECK (purpose IN ('driver_document','id_document','selfie','recording','lost_item_photo','ticket_attachment','dmc_photo')),
  content_type text NOT NULL,
  max_bytes    bigint NOT NULL,
  size_bytes   bigint,
  sha256       char(64),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','uploaded','deleted')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  uploaded_at  timestamptz
);
CREATE INDEX uploads_owner_idx ON uploads (owner_id, created_at DESC);

-- ---------- Help desk ----------
CREATE SEQUENCE ticket_ref_seq START 311;
CREATE TABLE support_tickets (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref          text UNIQUE NOT NULL DEFAULT ('S-' || nextval('ticket_ref_seq')),
  user_id      uuid NOT NULL REFERENCES users(id),
  as_role      text NOT NULL CHECK (as_role IN ('rider','driver')),
  category     text NOT NULL CHECK (category IN ('lost','found','fare','dispute','safety','driver','rider','damage','acct','payout','privacy','other')),
  trip_id      uuid REFERENCES trips(id),
  subject      text NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open','waiting_on_user','resolved','closed')),
  priority     int NOT NULL DEFAULT 3,           -- 1 safety, 2 money, 3 other
  assigned_to  uuid REFERENCES users(id),
  first_reply_at timestamptz,
  resolved_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER support_tickets_touch BEFORE UPDATE ON support_tickets FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX support_tickets_queue_idx ON support_tickets (status, priority, created_at) WHERE status IN ('open','waiting_on_user');
CREATE INDEX support_tickets_user_idx ON support_tickets (user_id, created_at DESC);

CREATE TABLE ticket_messages (
  id             bigserial PRIMARY KEY,
  ticket_id      uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  author_id      uuid NOT NULL REFERENCES users(id),
  from_staff     boolean NOT NULL DEFAULT false,
  body           text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  attachment_key text REFERENCES uploads(key),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE lost_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id       uuid NOT NULL UNIQUE REFERENCES support_tickets(id),
  trip_id         uuid NOT NULL REFERENCES trips(id),
  rider_id        uuid NOT NULL REFERENCES users(id),
  driver_id       uuid NOT NULL REFERENCES users(id),
  description     text NOT NULL,
  reported_by     text NOT NULL CHECK (reported_by IN ('rider','driver')),
  status          text NOT NULL DEFAULT 'reported' CHECK (status IN ('reported','found','not_found','return_arranged','returned','closed')),
  return_method   text CHECK (return_method IN ('help_point','delivery')),
  delivery_fee_cents bigint NOT NULL DEFAULT 0,  -- paid by the rider, 100% to the driver
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER lost_items_touch BEFORE UPDATE ON lost_items FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ---------- Trips: Drive My Car, flights, split fares ----------
ALTER TABLE trips ADD COLUMN dmc jsonb;            -- {car, registration, gearbox, why}
ALTER TABLE trips ADD COLUMN flight jsonb;         -- {number, date, direction: 'arrival'|'departure', lastStatus, checkedAt}
ALTER TABLE driver_profiles ADD COLUMN drives_manual boolean NOT NULL DEFAULT true;
ALTER TABLE driver_profiles ADD COLUMN dmc_insurance_ref text;   -- the Drive My Car insurer's policy reference for this driver

CREATE TABLE trip_photos (                          -- Drive My Car: photos of the client's car before and after
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id    uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  stage      text NOT NULL CHECK (stage IN ('before','after')),
  upload_key text NOT NULL REFERENCES uploads(key),
  taken_by   uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE fare_splits DROP CONSTRAINT fare_splits_status_check;
ALTER TABLE fare_splits ADD CONSTRAINT fare_splits_status_check CHECK (status IN ('pending','paid','declined','booker_charged','failed'));
ALTER TABLE fare_splits ADD COLUMN requested_at timestamptz;      -- set when the trip is charged
ALTER TABLE fare_splits ADD COLUMN responded_at timestamptz;
ALTER TABLE fare_splits ADD COLUMN payment_intent_id uuid REFERENCES payment_intents(id);
CREATE INDEX fare_splits_phone_idx ON fare_splits (payer_phone) WHERE status = 'pending';

-- ---------- Masked calls ----------
CREATE TABLE trip_calls (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id      uuid NOT NULL REFERENCES trips(id),
  caller_id    uuid NOT NULL REFERENCES users(id),
  callee_id    uuid NOT NULL REFERENCES users(id),
  provider     text NOT NULL,
  provider_ref text,
  status       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- ---------- Identity verification ----------
CREATE TABLE identity_documents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id_type        text NOT NULL CHECK (id_type IN ('sa_id','passport')),
  number_enc     text NOT NULL,                 -- AES-256-GCM, key DATA_ENCRYPTION_KEY
  number_hash    text NOT NULL,                 -- HMAC, to find the same ID on two accounts
  number_last3   text NOT NULL,
  date_of_birth  date,
  gender_from_id text,
  document_key   text REFERENCES uploads(key),
  selfie_key     text REFERENCES uploads(key),
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','passed','failed','review')),
  reason         text,
  decided_by     uuid REFERENCES users(id),
  decided_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX identity_documents_hash_idx ON identity_documents (number_hash);
CREATE INDEX identity_documents_review_idx ON identity_documents (status, created_at) WHERE status IN ('pending','review');
ALTER TABLE users ADD COLUMN gender_verified boolean NOT NULL DEFAULT false;

-- ---------- Driver bank details (encrypted) ----------
CREATE TABLE driver_bank_accounts (
  driver_id       uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  account_holder  text NOT NULL,
  bank_name       text NOT NULL,
  branch_code     text NOT NULL,
  account_type    text NOT NULL CHECK (account_type IN ('cheque','savings','transmission')),
  account_enc     text NOT NULL,
  account_last4   text NOT NULL,
  provider_recipient_ref text,               -- e.g. Paystack transfer recipient code
  verified        boolean NOT NULL DEFAULT false,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE payouts ADD COLUMN batch_ref text;
ALTER TABLE payouts ADD COLUMN failure_reason text;

-- ---------- Chat: voice and translation ----------
ALTER TABLE trip_messages ADD COLUMN original_body text;   -- what was said, when translated
ALTER TABLE trip_messages ADD COLUMN lang text;            -- detected language of the original
ALTER TABLE trip_messages ADD COLUMN via_voice boolean NOT NULL DEFAULT false;
ALTER TABLE trip_messages ADD COLUMN translated_by text;   -- provider name, null when not translated
ALTER TABLE trip_messages DROP CONSTRAINT trip_messages_body_check;
ALTER TABLE trip_messages ADD CONSTRAINT trip_messages_body_check CHECK (length(body) <= 2000);

-- ---------- Push devices ----------
CREATE UNIQUE INDEX devices_push_token_uidx ON devices (push_token) WHERE push_token IS NOT NULL;

-- ---------- Consents (POPIA) ----------
CREATE TABLE consents (
  id         bigserial PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('terms','privacy','location','marketing','recording')),
  version    text NOT NULL,
  granted    boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consents_user_idx ON consents (user_id, kind, created_at DESC);
ALTER TABLE users ADD COLUMN deleted_at timestamptz;

-- Place search by spoken text
CREATE INDEX places_name_trgm_idx ON places USING gin ((name || ' ' || keywords) gin_trgm_ops);

INSERT INTO platform_settings (key, value) VALUES
  ('retention_days', '{"gpsTrail": 90, "chat": 30, "recordings": 30, "recordingsWithIncident": 365, "otp": 1, "closedTickets": 730}'),
  ('lost_item_delivery_fee_cents', '4000'),
  ('split_pay_window_hours', '24'),
  ('flight_free_wait_min', '45')
ON CONFLICT (key) DO NOTHING;
