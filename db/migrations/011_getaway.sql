-- FUO Getaway · holiday shuttle and private chauffeur packages
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE getaway_categories (
  key        text PRIMARY KEY CHECK (key IN ('bakkie_4x4','suv_4x4','exec_shuttle','vip_vclass')),
  name       text NOT NULL,
  passengers int  NOT NULL CHECK (passengers > 0),   -- excluding the driver
  bags       int  NOT NULL CHECK (bags >= 0),
  active     boolean NOT NULL DEFAULT true
);

-- A vehicle qualifies for Getaway only when FUO has checked it fits one of the four categories.
ALTER TABLE vehicles
  ADD COLUMN getaway_category text REFERENCES getaway_categories(key),
  ADD COLUMN has_canopy boolean NOT NULL DEFAULT false,
  ADD COLUMN aircon boolean NOT NULL DEFAULT true,
  ADD COLUMN photo_keys text[] NOT NULL DEFAULT '{}';

CREATE SEQUENCE getaway_ref_seq START 100;
CREATE TABLE getaway_bookings (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref               text UNIQUE NOT NULL DEFAULT ('G' || nextval('getaway_ref_seq')),
  organiser_id      uuid NOT NULL REFERENCES users(id),
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','replacing','in_progress','completed','cancelled')),
  category          text NOT NULL REFERENCES getaway_categories(key),
  arrangement       text NOT NULL CHECK (arrangement IN ('dedicated','stay_park','drop_collect','one_way')),
  accommodation     text NOT NULL DEFAULT 'included' CHECK (accommodation IN ('included','customer')),
  pickup            geography(Point,4326) NOT NULL,
  pickup_address    text NOT NULL,
  destination       geography(Point,4326) NOT NULL,
  destination_address text NOT NULL,
  stops             jsonb NOT NULL DEFAULT '[]',     -- [{lat,lng,address}]
  depart_at         timestamptz NOT NULL,
  return_at         timestamptz,                     -- null for one-way
  adults            int NOT NULL CHECK (adults >= 1),
  children          int NOT NULL DEFAULT 0 CHECK (children >= 0),
  bags              int NOT NULL DEFAULT 0 CHECK (bags >= 0),
  special_luggage   text,
  child_seats       int NOT NULL DEFAULT 0 CHECK (child_seats >= 0),
  instructions      text,
  service_hours     jsonb,                           -- dedicated chauffeur: {"start":"08:00","end":"18:00"}
  quote             jsonb NOT NULL,                  -- the full price breakdown the customer accepted
  total_cents       bigint NOT NULL CHECK (total_cents > 0),
  platform_fee_bps  int NOT NULL,
  pay_mode          text NOT NULL DEFAULT 'full' CHECK (pay_mode IN ('full','equal','custom','group')),
  pay_deadline      timestamptz NOT NULL,
  driver_id         uuid REFERENCES users(id),
  vehicle_id        uuid REFERENCES vehicles(id),
  driver_accepted_at timestamptz,
  confirmed_at      timestamptz,
  allowance_released_at timestamptz,
  cancelled_at      timestamptz,
  cancel_reason     text,
  refund_cents      bigint NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (return_at IS NOT NULL OR arrangement = 'one_way'),
  CHECK (return_at IS NULL OR return_at > depart_at)
);
CREATE TRIGGER getaway_bookings_touch BEFORE UPDATE ON getaway_bookings FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX getaway_bookings_organiser_idx ON getaway_bookings (organiser_id, created_at DESC);

-- Who pays what. The organiser is always one of the contributors. Rows with expense_id belong to an extra expense.
CREATE TABLE getaway_expenses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id  uuid NOT NULL REFERENCES getaway_bookings(id) ON DELETE CASCADE,
  description text NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  mode        text NOT NULL CHECK (mode IN ('self','group')),
  change_id   uuid,                         -- set when the expense pays for an accepted change
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE getaway_contributors (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id    uuid NOT NULL REFERENCES getaway_bookings(id) ON DELETE CASCADE,
  expense_id    uuid REFERENCES getaway_expenses(id) ON DELETE CASCADE,
  user_id       uuid REFERENCES users(id),
  name          text NOT NULL,
  phone         text,
  email         citext,
  passengers    int NOT NULL DEFAULT 1 CHECK (passengers >= 0),
  share_cents   bigint NOT NULL CHECK (share_cents >= 0),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','covered','replaced','refunded')),
  is_organiser  boolean NOT NULL DEFAULT false,
  pay_token     text UNIQUE NOT NULL,        -- secret in the payment link; pay without the app
  invited_via   text[] NOT NULL DEFAULT '{}',
  last_reminded_at timestamptz,
  paid_at       timestamptz,
  paid_cents    bigint NOT NULL DEFAULT 0,
  gateway_ref   text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX getaway_contributors_booking_idx ON getaway_contributors (booking_id);

-- Offers to eligible drivers. The first to accept gets the whole holiday.
CREATE TABLE getaway_offers (
  booking_id   uuid NOT NULL REFERENCES getaway_bookings(id) ON DELETE CASCADE,
  driver_id    uuid NOT NULL REFERENCES users(id),
  vehicle_id   uuid NOT NULL REFERENCES vehicles(id),
  status       text NOT NULL DEFAULT 'offered' CHECK (status IN ('offered','accepted','declined','withdrawn','released')),
  offered_at   timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz,
  reason       text,
  PRIMARY KEY (booking_id, driver_id)
);
CREATE INDEX getaway_offers_driver_idx ON getaway_offers (driver_id, status);

-- A driver's reserved holiday periods. The database itself refuses two overlapping reservations.
CREATE TABLE driver_reservations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id  uuid NOT NULL REFERENCES users(id),
  booking_id uuid NOT NULL REFERENCES getaway_bookings(id) ON DELETE CASCADE,
  period     tstzrange NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  EXCLUDE USING gist (driver_id WITH =, period WITH &&)
);

-- Changes during the holiday: quoted, approved by the customer, then accepted by the driver.
CREATE TABLE getaway_changes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id  uuid NOT NULL REFERENCES getaway_bookings(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('add_stop','extend','collection_time','extra_service')),
  details     jsonb NOT NULL,
  extra_cents bigint NOT NULL DEFAULT 0 CHECK (extra_cents >= 0),
  status      text NOT NULL DEFAULT 'quoted' CHECK (status IN ('quoted','awaiting_driver','accepted','declined','withdrawn')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  decided_at  timestamptz
);

INSERT INTO getaway_categories (key, name, passengers, bags) VALUES
  ('bakkie_4x4', '4×4 Double Cab Bakkie', 4, 6),
  ('suv_4x4', 'SUV / 4×4', 6, 4),
  ('exec_shuttle', 'Executive Shuttle', 13, 13),
  ('vip_vclass', 'VIP V-Class', 7, 6);

ALTER TABLE payment_intents DROP CONSTRAINT IF EXISTS payment_intents_purpose_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_purpose_check CHECK (purpose IN ('trip','tip','wallet_topup','getaway'));
ALTER TABLE payment_intents ADD COLUMN getaway_booking_id uuid REFERENCES getaway_bookings(id);
ALTER TABLE payment_intents ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_user_check CHECK (user_id IS NOT NULL OR purpose = 'getaway');

CREATE TABLE getaway_ratings (
  booking_id uuid NOT NULL REFERENCES getaway_bookings(id) ON DELETE CASCADE,
  from_user  uuid NOT NULL REFERENCES users(id),
  to_user    uuid NOT NULL REFERENCES users(id),
  stars      int NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment    text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (booking_id, from_user)
);
