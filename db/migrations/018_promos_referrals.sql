-- FUO Rides · 018 promo codes and refer-a-friend.
-- FUO pays every discount (ledger: Dr promotions). The driver's 80% is always worked out on the full fare.
-- A rider always pays at least promo_min_charge_cents (R10) by card or wallet, so a trip is never free to book and abandon.
CREATE TABLE promo_codes (
  code            text PRIMARY KEY CHECK (code ~ '^[A-Z0-9]{4,20}$'),
  kind            text NOT NULL DEFAULT 'promo' CHECK (kind IN ('promo', 'referral')),
  description     text NOT NULL DEFAULT '',
  owner_id        uuid REFERENCES users(id),            -- referral: the rider who shares the code
  cents_off       int CHECK (cents_off > 0),
  pct_off         int CHECK (pct_off BETWEEN 1 AND 100),
  max_off_cents   int CHECK (max_off_cents > 0),         -- cap for percentage codes
  first_trip_only boolean NOT NULL DEFAULT false,
  uses_left       int CHECK (uses_left >= 0),            -- NULL: no overall limit
  per_user        int NOT NULL DEFAULT 1 CHECK (per_user >= 1),
  reward_cents    int NOT NULL DEFAULT 0 CHECK (reward_cents >= 0),   -- referral: wallet credit for the owner after the friend's first paid trip
  expires_at      timestamptz,
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (cents_off IS NOT NULL OR pct_off IS NOT NULL),
  CHECK (kind = 'promo' OR owner_id IS NOT NULL)
);
CREATE UNIQUE INDEX promo_codes_one_referral ON promo_codes (owner_id) WHERE kind = 'referral';

CREATE TABLE promo_redemptions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code       text NOT NULL REFERENCES promo_codes(code),
  user_id    uuid NOT NULL REFERENCES users(id),
  trip_id    uuid NOT NULL UNIQUE REFERENCES trips(id),
  cents      int NOT NULL CHECK (cents >= 0),
  used_at    timestamptz,                                 -- set when the trip is paid
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX promo_redemptions_user ON promo_redemptions (user_id, code);

ALTER TABLE trips ADD COLUMN discount_cents int NOT NULL DEFAULT 0 CHECK (discount_cents >= 0 AND discount_cents <= fare_cents),
                  ADD COLUMN promo_code text;
