-- FUO Rides · 006 trips, offers, events, live route, PINs, ratings
CREATE SEQUENCE trip_ref_seq START 1000;

CREATE TABLE trips (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref                text UNIQUE NOT NULL DEFAULT ('T' || nextval('trip_ref_seq')),
  rider_id           uuid NOT NULL REFERENCES users(id),
  booked_for         jsonb,                     -- ride for someone else {name, phone}
  driver_id          uuid REFERENCES users(id),
  vehicle_id         uuid REFERENCES vehicles(id),
  quote_id           uuid NOT NULL UNIQUE REFERENCES quotes(id),
  ride_class         text NOT NULL REFERENCES ride_classes(key),
  pax                int NOT NULL DEFAULT 1,
  options            jsonb NOT NULL DEFAULT '{}',   -- {childSeats, pet, wheelchair, assist, womenOnly, waitUntilInside, recordAudio}
  status             text NOT NULL DEFAULT 'requested' CHECK (status IN
                       ('scheduled','requested','offered','accepted','arrived','in_progress','completed','cancelled','no_driver')),
  pickup             geography(Point,4326) NOT NULL,
  pickup_address     text NOT NULL,
  dropoff            geography(Point,4326) NOT NULL,
  dropoff_address    text NOT NULL,
  distance_m         int NOT NULL,
  fare_cents         bigint NOT NULL,            -- locked from the quote
  waiting_fee_cents  bigint NOT NULL DEFAULT 0,  -- 100% to the driver
  tip_cents          bigint NOT NULL DEFAULT 0,  -- 100% to the driver
  platform_fee_bps   int NOT NULL,               -- copied from the quote (default 1800 = 18%)
  payment_method_id  uuid,
  org_id             uuid,                       -- corporate trips
  cost_centre_id     uuid,
  scheduled_for      timestamptz,
  dispatch_attempts  int NOT NULL DEFAULT 0,
  requested_at       timestamptz NOT NULL DEFAULT now(),
  accepted_at        timestamptz,
  arrived_at         timestamptz,
  started_at         timestamptz,
  completed_at       timestamptz,
  cancelled_at       timestamptz,
  cancelled_by       uuid REFERENCES users(id),
  cancel_reason      text,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trips_touch BEFORE UPDATE ON trips FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX trips_rider_idx ON trips (rider_id, requested_at DESC);
CREATE INDEX trips_driver_idx ON trips (driver_id, requested_at DESC);
CREATE INDEX trips_status_idx ON trips (status) WHERE status NOT IN ('completed','cancelled','no_driver');
-- A rider and a driver can each be on only one live trip.
CREATE UNIQUE INDEX trips_one_live_per_rider ON trips (rider_id)
  WHERE status IN ('requested','offered','accepted','arrived','in_progress');
CREATE UNIQUE INDEX trips_one_live_per_driver ON trips (driver_id)
  WHERE status IN ('accepted','arrived','in_progress');

CREATE TABLE trip_stops (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id    uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  seq        int NOT NULL,
  location   geography(Point,4326) NOT NULL,
  address    text NOT NULL,
  reached_at timestamptz,
  UNIQUE (trip_id, seq)
);

-- Dispatch offers: one pending offer per trip at a time; expires after offer_timeout_s.
CREATE TABLE trip_offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id      uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  driver_id    uuid NOT NULL REFERENCES users(id),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','expired','cancelled')),
  distance_m   int,
  eta_s        int,
  offered_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
CREATE UNIQUE INDEX trip_offers_one_pending ON trip_offers (trip_id) WHERE status = 'pending';
CREATE UNIQUE INDEX trip_offers_driver_pending ON trip_offers (driver_id) WHERE status = 'pending';
CREATE INDEX trip_offers_expiry_idx ON trip_offers (expires_at) WHERE status = 'pending';

CREATE TABLE trip_events (
  id       bigserial PRIMARY KEY,
  trip_id  uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  type     text NOT NULL,
  actor_id uuid,
  data     jsonb NOT NULL DEFAULT '{}',
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX trip_events_trip_idx ON trip_events (trip_id, id);

-- GPS breadcrumbs during a trip (3-5 s). Partition by month in production (see docs).
CREATE TABLE trip_routes (
  id          bigserial PRIMARY KEY,
  trip_id     uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  driver_id   uuid NOT NULL,
  location    geography(Point,4326) NOT NULL,
  speed_kmh   real,
  heading     real,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX trip_routes_trip_idx ON trip_routes (trip_id, recorded_at);

-- Rider shows the PIN; driver types it. Typing the PIN reversed is the silent duress code
-- (prototype guarantees PINs are not palindromes for exactly this reason).
CREATE TABLE pins (
  trip_id     uuid PRIMARY KEY REFERENCES trips(id) ON DELETE CASCADE,
  pin         char(4) NOT NULL CHECK (pin ~ '^[0-9]{4}$'),
  attempts    int NOT NULL DEFAULT 0,
  verified_at timestamptz,
  duress_at   timestamptz
);

CREATE TABLE ratings (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id    uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  from_user  uuid NOT NULL REFERENCES users(id),
  to_user    uuid NOT NULL REFERENCES users(id),
  stars      int NOT NULL CHECK (stars BETWEEN 1 AND 5),
  tags       text[] NOT NULL DEFAULT '{}',
  comment    text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (trip_id, from_user)
);

CREATE TABLE trip_messages (
  id        bigserial PRIMARY KEY,
  trip_id   uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  sender_id uuid NOT NULL REFERENCES users(id),
  body      text NOT NULL CHECK (length(body) <= 1000),
  sent_at   timestamptz NOT NULL DEFAULT now()
);
