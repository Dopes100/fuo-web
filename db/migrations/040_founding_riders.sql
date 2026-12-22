-- FUO Founding Riders Rewards (20 December 2026).
--
-- The first verified riders (1,000 at launch) get promotional reward credit (R150 at launch) that unlocks after they
-- complete a number of qualifying paid trips (25 at launch). Everything here is an INTERNAL PROMOTIONAL LEDGER:
-- giving or unlocking a reward moves no real money (no bank transfer, card or payment gateway transaction).
-- Real money moves only when unlocked credit pays for a trip: FUO then pays the driver's normal share from company
-- funds (ledger expense account reward_credit), so the driver's earnings are never reduced by the promotion.
--
-- All amounts are cents (ZAR). Balances are changed only by the API, never by the apps.

CREATE TABLE promo_campaigns (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key                  text UNIQUE NOT NULL,
  name                 text NOT NULL,
  status               text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused')),
  reward_cents         bigint NOT NULL CHECK (reward_cents > 0),
  required_trips       int NOT NULL CHECK (required_trips BETWEEN 1 AND 500),
  max_participants     int NOT NULL CHECK (max_participants > 0),
  budget_cents         bigint NOT NULL CHECK (budget_cents > 0),         -- maximum promotional allocation
  min_fare_cents       bigint NOT NULL DEFAULT 0 CHECK (min_fare_cents >= 0),
  qualify_days         int NOT NULL CHECK (qualify_days BETWEEN 1 AND 730),   -- time to complete the qualifying trips
  valid_days           int NOT NULL CHECK (valid_days BETWEEN 1 AND 730),     -- time to use the credit once unlocked
  -- Which trips count (fraud and collusion controls).
  max_trips_per_day    int NOT NULL DEFAULT 4 CHECK (max_trips_per_day BETWEEN 1 AND 50),
  max_trips_per_driver int NOT NULL DEFAULT 5 CHECK (max_trips_per_driver BETWEEN 1 AND 500),
  min_distance_m       int NOT NULL DEFAULT 1000 CHECK (min_distance_m >= 0),
  min_duration_s       int NOT NULL DEFAULT 180 CHECK (min_duration_s >= 0),
  -- Counters, changed only by atomic allocation (UPDATE ... WHERE participants < max_participants).
  participants         int NOT NULL DEFAULT 0 CHECK (participants >= 0),
  allocated_cents      bigint NOT NULL DEFAULT 0 CHECK (allocated_cents >= 0),
  activated_at         timestamptz,
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  -- The rider limit and the budget are enforced by the database itself: no code path can go past them.
  CONSTRAINT promo_campaigns_rider_limit CHECK (participants <= max_participants),
  CONSTRAINT promo_campaigns_budget_limit CHECK (allocated_cents <= budget_cents)
);
CREATE TRIGGER promo_campaigns_touch BEFORE UPDATE ON promo_campaigns FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
-- One campaign gives rewards at a time.
CREATE UNIQUE INDEX promo_campaigns_one_active ON promo_campaigns ((true)) WHERE status = 'active';

-- One reward per rider per campaign, and one per verified person (keyed hash of the ID number).
CREATE TABLE promo_rewards (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id      uuid NOT NULL REFERENCES promo_campaigns(id),
  rider_id         uuid NOT NULL REFERENCES users(id),
  identity_hash    text NOT NULL,
  status           text NOT NULL DEFAULT 'locked' CHECK (status IN ('locked','available','used','expired','forfeited')),
  allocation_cents bigint NOT NULL CHECK (allocation_cents > 0),
  locked_cents     bigint NOT NULL DEFAULT 0,
  available_cents  bigint NOT NULL DEFAULT 0,
  reserved_cents   bigint NOT NULL DEFAULT 0,   -- set aside for a trip that is under way
  redeemed_cents   bigint NOT NULL DEFAULT 0,   -- spent on trips (paid by FUO)
  expired_cents    bigint NOT NULL DEFAULT 0,
  forfeited_cents  bigint NOT NULL DEFAULT 0,
  qualifying_trips int NOT NULL DEFAULT 0 CHECK (qualifying_trips >= 0),
  required_trips   int NOT NULL CHECK (required_trips > 0),   -- the rule when the rider joined
  enrolled_at      timestamptz NOT NULL,
  qualify_by       timestamptz NOT NULL,                       -- qualification deadline
  unlocked_at      timestamptz,
  expires_at       timestamptz,                                -- unlocked credit can be used until then
  on_hold          boolean NOT NULL DEFAULT false,             -- under review: cannot unlock or be spent
  welcome_seen_at  timestamptz,
  unlock_seen_at   timestamptz,
  expiry_warned_at timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promo_rewards_buckets_positive CHECK (locked_cents >= 0 AND available_cents >= 0 AND reserved_cents >= 0
    AND redeemed_cents >= 0 AND expired_cents >= 0 AND forfeited_cents >= 0),
  -- Every cent of the allocation is in exactly one bucket: credit can move, never appear or vanish.
  CONSTRAINT promo_rewards_buckets_add_up CHECK (locked_cents + available_cents + reserved_cents + redeemed_cents
    + expired_cents + forfeited_cents = allocation_cents),
  CONSTRAINT promo_rewards_one_per_rider UNIQUE (campaign_id, rider_id),
  CONSTRAINT promo_rewards_one_per_person UNIQUE (campaign_id, identity_hash)
);
CREATE TRIGGER promo_rewards_touch BEFORE UPDATE ON promo_rewards FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX promo_rewards_rider_idx ON promo_rewards (rider_id);
CREATE INDEX promo_rewards_due_idx ON promo_rewards (status, qualify_by, expires_at);

-- The reward's own ledger: every movement of credit, with the balances after it. Append-only.
CREATE TABLE promo_reward_transactions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq             bigint GENERATED ALWAYS AS IDENTITY UNIQUE,   -- the order things happened, also within one transaction
  reward_id       uuid NOT NULL REFERENCES promo_rewards(id),
  rider_id        uuid NOT NULL REFERENCES users(id),
  kind            text NOT NULL CHECK (kind IN ('allocate','unlock','reserve','release','redeem','restore','expire','forfeit')),
  cents           bigint NOT NULL CHECK (cents >= 0),
  trip_id         uuid REFERENCES trips(id),
  journal_id      uuid REFERENCES ledger_journals(id),   -- the money journal, when FUO paid a driver for a trip
  driver_cents    bigint NOT NULL DEFAULT 0,             -- the driver's earnings this credit paid for (redeem) or took back (restore)
  idempotency_key text NOT NULL UNIQUE,
  actor_id        uuid REFERENCES users(id),             -- staff member, for manual actions
  note            text,
  locked_after    bigint NOT NULL,
  available_after bigint NOT NULL,
  reserved_after  bigint NOT NULL,
  redeemed_after  bigint NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX promo_reward_tx_reward_idx ON promo_reward_transactions (reward_id, seq);
CREATE INDEX promo_reward_tx_trip_idx ON promo_reward_transactions (trip_id);
CREATE TRIGGER promo_reward_transactions_append_only BEFORE UPDATE OR DELETE ON promo_reward_transactions
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Whether each paid trip counted towards a reward, and why not. One row per reward and trip: never counted twice.
CREATE TABLE promo_trip_checks (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reward_id  uuid NOT NULL REFERENCES promo_rewards(id),
  trip_id    uuid NOT NULL REFERENCES trips(id),
  driver_id  uuid REFERENCES users(id),
  status     text NOT NULL CHECK (status IN ('counted','excluded','reversed')),
  reason     text,
  paid_cents bigint NOT NULL DEFAULT 0,      -- what the rider paid themselves (card or FUO Wallet), without tips
  local_day  date NOT NULL,                  -- the trip's day in South Africa, for the daily limit
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promo_trip_checks_once UNIQUE (reward_id, trip_id)
);
CREATE TRIGGER promo_trip_checks_touch BEFORE UPDATE ON promo_trip_checks FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX promo_trip_checks_trip_idx ON promo_trip_checks (trip_id);

-- Suspicious activity for staff to review (same person as driver and rider, the same pair again and again, very short trips,
-- refunds and disputes after a reward was unlocked).
CREATE TABLE promo_flags (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reward_id   uuid NOT NULL REFERENCES promo_rewards(id),
  rider_id    uuid NOT NULL REFERENCES users(id),
  trip_id     uuid REFERENCES trips(id),
  driver_id   uuid REFERENCES users(id),
  kind        text NOT NULL,
  severity    text NOT NULL DEFAULT 'review' CHECK (severity IN ('review','high')),
  detail      jsonb NOT NULL DEFAULT '{}',
  dedupe_key  text UNIQUE,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','cleared','forfeited')),
  note        text,
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX promo_flags_open_idx ON promo_flags (status, created_at);
CREATE INDEX promo_flags_reward_idx ON promo_flags (reward_id);

-- Trips: the rider's choice to pay with reward credit, the credit set aside when the trip was requested, and what it paid.
ALTER TABLE trips ADD COLUMN use_reward boolean NOT NULL DEFAULT false,
  ADD COLUMN reward_id uuid REFERENCES promo_rewards(id),
  ADD COLUMN reward_reserved_cents bigint NOT NULL DEFAULT 0 CHECK (reward_reserved_cents >= 0),
  ADD COLUMN reward_cents bigint NOT NULL DEFAULT 0 CHECK (reward_cents >= 0);

-- The launch campaign, as FUO specified it. It starts as a DRAFT: nobody gets a reward until an administrator
-- checks the settings and activates it in the staff console (Promotions and Rewards).
INSERT INTO promo_campaigns (key, name, status, reward_cents, required_trips, max_participants, budget_cents, min_fare_cents, qualify_days, valid_days)
VALUES ('founding_riders', 'FUO Founding Riders Rewards', 'draft', 15000, 25, 1000, 15000000, 5000, 60, 60)
ON CONFLICT (key) DO NOTHING;
