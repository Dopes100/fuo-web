-- FUO Rides · 007 payments and the double-entry ledger
-- All money is integer cents (ZAR). No floating point anywhere in money paths.
CREATE TABLE payment_methods (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('card','wallet','corporate')),
  gateway    text,                 -- 'mock' | 'peach' | 'paystack'
  token      text,                 -- gateway token; card numbers NEVER touch FUO servers
  brand      text,
  last4      char(4),
  exp_month  int,
  exp_year   int,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX payment_methods_user_idx ON payment_methods (user_id) WHERE deleted_at IS NULL;

CREATE TABLE payment_intents (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id           uuid REFERENCES trips(id),
  user_id           uuid NOT NULL REFERENCES users(id),
  payment_method_id uuid REFERENCES payment_methods(id),
  purpose           text NOT NULL CHECK (purpose IN ('trip','tip','wallet_topup')),
  gateway           text NOT NULL,
  gateway_ref       text,
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),
  gateway_fee_cents bigint NOT NULL DEFAULT 0,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed','refunded','partially_refunded')),
  idempotency_key   text NOT NULL UNIQUE,
  failure_reason    text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER payment_intents_touch BEFORE UPDATE ON payment_intents FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE ledger_accounts (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code     text UNIQUE NOT NULL,      -- e.g. platform_revenue, driver_payable:<uuid>
  kind     text NOT NULL CHECK (kind IN ('asset','liability','revenue','expense')),
  owner_id uuid REFERENCES users(id),
  name     text NOT NULL
);

CREATE TABLE ledger_journals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL,      -- trip_payment, tip, wallet_topup, payout, refund, gateway_fee
  ref_type        text,
  ref_id          uuid,
  memo            text,
  idempotency_key text UNIQUE,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- Debit = positive, credit = negative. Each journal must sum to zero (checked at commit).
CREATE TABLE ledger_entries (
  id           bigserial PRIMARY KEY,
  journal_id   uuid NOT NULL REFERENCES ledger_journals(id),
  account_id   uuid NOT NULL REFERENCES ledger_accounts(id),
  amount_cents bigint NOT NULL CHECK (amount_cents <> 0),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_entries_account_idx ON ledger_entries (account_id);
CREATE INDEX ledger_entries_journal_idx ON ledger_entries (journal_id);

CREATE OR REPLACE FUNCTION ledger_journal_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s bigint;
BEGIN
  SELECT coalesce(sum(amount_cents),0) INTO s FROM ledger_entries WHERE journal_id = NEW.journal_id;
  IF s <> 0 THEN RAISE EXCEPTION 'ledger journal % is unbalanced by % cents', NEW.journal_id, s; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_journal_balanced();
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE VIEW ledger_balances AS
  SELECT a.id, a.code, a.kind, a.owner_id, coalesce(sum(e.amount_cents),0)::bigint AS balance_cents
  FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
  GROUP BY a.id;

CREATE TABLE tips (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id      uuid NOT NULL REFERENCES trips(id),
  rider_id     uuid NOT NULL REFERENCES users(id),
  driver_id    uuid NOT NULL REFERENCES users(id),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  journal_id   uuid REFERENCES ledger_journals(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Split fare: each payer's share. Shares always sum exactly to the fare (no lost cent).
CREATE TABLE fare_splits (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id      uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  payer_phone  text NOT NULL,
  payer_id     uuid REFERENCES users(id),
  share_cents  bigint NOT NULL,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','declined'))
);

CREATE TABLE payouts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id    uuid NOT NULL REFERENCES users(id),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','paid','failed')),
  provider_ref text,
  period_end   timestamptz NOT NULL,
  journal_id   uuid REFERENCES ledger_journals(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  paid_at      timestamptz
);

CREATE TABLE refunds (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_intent_id uuid NOT NULL REFERENCES payment_intents(id),
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),
  reason            text NOT NULL,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed')),
  journal_id        uuid REFERENCES ledger_journals(id),
  created_by        uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE SEQUENCE invoice_no_seq START 1;
CREATE TABLE invoices (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number     text UNIQUE NOT NULL DEFAULT ('FUO-' || to_char(now(),'YYYY') || '-' || lpad(nextval('invoice_no_seq')::text, 6, '0')),
  trip_id    uuid UNIQUE REFERENCES trips(id),
  rider_id   uuid NOT NULL REFERENCES users(id),
  data       jsonb NOT NULL,      -- full receipt incl. platform fee and driver share
  issued_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vouchers (
  code         text PRIMARY KEY,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  max_uses     int NOT NULL DEFAULT 1,
  uses         int NOT NULL DEFAULT 0,
  expires_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE voucher_redemptions (
  code       text NOT NULL REFERENCES vouchers(code),
  user_id    uuid NOT NULL REFERENCES users(id),
  journal_id uuid REFERENCES ledger_journals(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (code, user_id)
);
