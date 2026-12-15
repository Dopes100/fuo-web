-- FUO Rides · 026 pre-authorisation (hold) -> final capture, payment statuses, webhooks, receipts, disputes
-- Card numbers, CVV, PINs and bank passwords are NEVER stored: only gateway tokens and the last 4 digits.

-- Apple Pay / Google Pay are gateway-tokenised cards; cash only when FUO admin enables it.
ALTER TABLE payment_methods DROP CONSTRAINT IF EXISTS payment_methods_kind_check;
ALTER TABLE payment_methods ADD CONSTRAINT payment_methods_kind_check CHECK (kind IN ('card','wallet','corporate','apple_pay','google_pay','cash'));
ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS funding text CHECK (funding IN ('debit','credit','prepaid','unknown'));
ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS sandbox boolean NOT NULL DEFAULT true;   -- token made with sandbox keys

-- One authorisation hold per attempt. A trip can have several (an incremental or extra hold, a new card after a decline).
CREATE TABLE payment_holds (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id           uuid REFERENCES trips(id),
  user_id           uuid NOT NULL REFERENCES users(id),
  payment_method_id uuid REFERENCES payment_methods(id),
  split_id          uuid REFERENCES fare_splits(id),                -- a passenger's own share of a split fare
  source            text NOT NULL CHECK (source IN ('card','wallet')),
  purpose           text NOT NULL DEFAULT 'trip' CHECK (purpose IN ('trip','increment','extra')),
  gateway           text NOT NULL,
  gateway_ref       text,
  idempotency_key   text NOT NULL UNIQUE,
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),      -- currently authorised
  captured_cents    bigint NOT NULL DEFAULT 0,
  released_cents    bigint NOT NULL DEFAULT 0,
  status            text NOT NULL DEFAULT 'awaiting_authorisation' CHECK (status IN
                      ('awaiting_authorisation','requires_action','authorised','authorisation_failed','capture_pending',
                       'captured','authorisation_released','expired')),
  action_url        text,                                           -- 3D Secure page the rider must open
  failure_reason    text,
  expires_at        timestamptz,
  capture_attempts  int NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_holds_trip_idx ON payment_holds (trip_id);
CREATE INDEX payment_holds_user_idx ON payment_holds (user_id, created_at DESC);
CREATE INDEX payment_holds_open_idx ON payment_holds (status) WHERE status IN ('awaiting_authorisation','requires_action','authorised','capture_pending');
CREATE TRIGGER payment_holds_touch BEFORE UPDATE ON payment_holds FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- The trip's payment status, as the rider, driver and finance see it.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS payment_status text CHECK (payment_status IN
  ('awaiting_authorisation','authorised','authorisation_failed','capture_pending','partially_paid','payment_successful',
   'payment_failed','authorisation_released','refund_pending','partially_refunded','fully_refunded','disputed','chargeback'));
ALTER TABLE trips ADD COLUMN IF NOT EXISTS pay_cash boolean NOT NULL DEFAULT false;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS toll_cents bigint NOT NULL DEFAULT 0;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS duration_cents bigint NOT NULL DEFAULT 0;     -- overtime charge, off unless an admin sets a rate
ALTER TABLE trips ADD COLUMN IF NOT EXISTS final_cents bigint;                           -- what the rider owes after the trip
ALTER TABLE trips ADD COLUMN IF NOT EXISTS hold_cents bigint;                            -- the amount shown in the hold message
ALTER TABLE trips ADD COLUMN IF NOT EXISTS duration_s int;

-- Every change of payment status, with who/what caused it (gateway, webhook, job, admin).
CREATE TABLE payment_events (
  id         bigserial PRIMARY KEY,
  trip_id    uuid REFERENCES trips(id),
  hold_id    uuid REFERENCES payment_holds(id),
  status     text NOT NULL,
  cents      bigint,
  source     text NOT NULL,          -- 'gateway' | 'webhook' | 'job' | 'admin' | 'system'
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_events_trip_idx ON payment_events (trip_id, id);

-- Money the rider still owes (a capture or extra amount that failed). Settled by "Pay now".
CREATE TABLE payment_balances (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id     uuid NOT NULL REFERENCES trips(id),
  user_id     uuid NOT NULL REFERENCES users(id),
  cents       bigint NOT NULL CHECK (cents > 0),
  reason      text NOT NULL,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','settled','written_off')),
  settled_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (trip_id, reason)
);
CREATE INDEX payment_balances_open_idx ON payment_balances (user_id) WHERE status = 'open';

-- Gateway webhooks: stored once per provider event id, so a repeated delivery is ignored.
CREATE TABLE webhook_events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider     text NOT NULL,
  event_id     text NOT NULL,
  type         text NOT NULL,
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  result       text,
  UNIQUE (provider, event_id)
);

-- Disputes and chargebacks raised by the rider's bank.
CREATE TABLE payment_disputes (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_intent_id uuid NOT NULL REFERENCES payment_intents(id),
  trip_id           uuid REFERENCES trips(id),
  kind              text NOT NULL CHECK (kind IN ('dispute','chargeback')),
  cents             bigint NOT NULL CHECK (cents > 0),
  status            text NOT NULL DEFAULT 'open' CHECK (status IN ('open','won','lost')),
  gateway_ref       text,
  reason            text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  closed_at         timestamptz,
  UNIQUE (payment_intent_id, kind)
);

-- Suspicious payment activity for the finance team.
CREATE TABLE payment_flags (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid REFERENCES users(id),
  trip_id    uuid REFERENCES trips(id),
  kind       text NOT NULL,          -- card_testing, many_new_cards, high_value_new_account, repeated_declines, chargeback
  detail     jsonb NOT NULL DEFAULT '{}',
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open','cleared','blocked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz
);
CREATE INDEX payment_flags_open_idx ON payment_flags (status, created_at DESC);

-- Payment status for intents gains refund_pending / disputed / chargeback.
ALTER TABLE payment_intents DROP CONSTRAINT IF EXISTS payment_intents_status_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_status_check CHECK (status IN
  ('pending','succeeded','failed','refund_pending','refunded','partially_refunded','disputed','chargeback'));
ALTER TABLE payment_intents ADD COLUMN IF NOT EXISTS hold_id uuid REFERENCES payment_holds(id);
ALTER TABLE payment_intents DROP CONSTRAINT IF EXISTS payment_intents_purpose_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_purpose_check CHECK (purpose IN ('trip','tip','wallet_topup','getaway','cancellation_fee','balance'));

-- Receipts: a numbered document for every capture, extra payment and refund.
CREATE SEQUENCE IF NOT EXISTS receipt_seq START 1001;
CREATE TABLE receipts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number     text NOT NULL UNIQUE,   -- FUO-R-2026-001001
  trip_id    uuid REFERENCES trips(id),
  user_id    uuid NOT NULL REFERENCES users(id),
  kind       text NOT NULL CHECK (kind IN ('trip','additional_payment','refund','cancellation_fee')),
  ref_id     uuid,                   -- payment_intent or refund this document is for
  data       jsonb NOT NULL,
  emailed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, ref_id)
);
CREATE INDEX receipts_trip_idx ON receipts (trip_id);

-- Email outbox (receipts). Sent by the configured email provider; 'outbox' only stores them.
CREATE TABLE email_outbox (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid REFERENCES users(id),
  to_email   text NOT NULL,
  subject    text NOT NULL,
  html       text NOT NULL,
  status     text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  provider_ref text,
  error      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at    timestamptz
);

-- Refund approval: large refunds need a second, verified admin step.
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS gateway_ref text;
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS step_up boolean NOT NULL DEFAULT false;

-- Payouts: only to verified drivers and verified bank accounts.
ALTER TABLE driver_bank_accounts ADD COLUMN IF NOT EXISTS verified_at timestamptz;
ALTER TABLE driver_bank_accounts ADD COLUMN IF NOT EXISTS verify_ref text;

INSERT INTO platform_settings (key, value, description) VALUES
  ('cash_enabled', 'false', 'Allow riders to pay cash (FUO admin decision)'),
  ('hold_buffer_bps', '0', 'Extra % added to the estimate when placing the hold (0 = hold the estimate)'),
  ('increase_notice_bps', '1000', 'Tell the rider during the trip when the fare rises more than this % over the hold'),
  ('auth_fail_limit', '3', 'Declined authorisations allowed per rider in 15 minutes'),
  ('refund_step_up_cents', '100000', 'Refunds above this need a verification code (R1,000)'),
  ('payout_step_up_cents', '500000', 'Manual payouts above this need a verification code (R5,000)'),
  ('earnings_clear_hours', '48', 'Hours before captured earnings become available for withdrawal'),
  ('overtime_per_min_cents', '0', 'Charge per minute beyond the estimated duration + grace (0 = off: FUO prices upfront)'),
  ('overtime_grace_min', '10', 'Minutes of delay that are never charged'),
  ('vat_registered', 'false', 'Is FUO registered for VAT? Receipts show VAT only when true'),
  ('vat_bps', '1500', 'VAT rate (15%)'),
  ('company_details', '{"name":"FUO (Pty) Ltd","registration":"[to be added]","vat":null,"address":"[to be added]","supportEmail":"help@fuo.co.za","supportPhone":"[to be added]"}', 'Company details printed on receipts')
ON CONFLICT (key) DO NOTHING;

-- Split fares: a passenger accepts and authorises their own share before the trip ends ('accepted').
ALTER TABLE fare_splits DROP CONSTRAINT IF EXISTS fare_splits_status_check;
ALTER TABLE fare_splits ADD CONSTRAINT fare_splits_status_check CHECK (status IN ('pending','accepted','paid','declined','booker_charged','failed'));
ALTER TABLE fare_splits ADD COLUMN IF NOT EXISTS invited_at timestamptz;
