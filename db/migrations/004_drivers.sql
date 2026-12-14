-- FUO Rides · 004 drivers, documents, vehicles, verification
CREATE TABLE driver_profiles (
  user_id                  uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  approval_status          text NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending','approved','rejected','suspended')),
  approved_by              uuid REFERENCES users(id),
  approved_at              timestamptz,
  licence_no               text,
  pdp_no                   text,                        -- Professional Driving Permit
  women_riders_only        boolean NOT NULL DEFAULT false,  -- woman driver takes women riders only
  avoid_red_zones_at_night boolean NOT NULL DEFAULT false,  -- prototype: nightRed
  offers_child_seat        boolean NOT NULL DEFAULT false,
  accepts_pets             boolean NOT NULL DEFAULT false,
  wheelchair_accessible    boolean NOT NULL DEFAULT false,
  support_partner          jsonb,                       -- Drive My Car support car {name, vehicle, plate}
  bank_account_ref         text,                        -- token from payout provider; never raw bank details
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER driver_profiles_touch BEFORE UPDATE ON driver_profiles FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- A driver may go online only when every REQUIRED kind (see platform_settings
-- 'required_driver_documents') is approved and unexpired.
CREATE TABLE driver_documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('licence','pdp','vehicle_registration','roadworthy','insurance','bank_confirmation','id_document','police_clearance')),
  storage_key text,                     -- object storage key (encrypted bucket)
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  expires_on  date,
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX driver_documents_driver_idx ON driver_documents (driver_id, kind);

-- Results from KYC / criminal-record / licence providers.
CREATE TABLE verification_checks (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider   text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('id_number','face_match','liveness','criminal_record','licence')),
  status     text NOT NULL CHECK (status IN ('pending','passed','failed','review')),
  score      numeric(4,3),
  reference  text,
  result     jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ride_classes (
  key          text PRIMARY KEY,
  name         text NOT NULL,
  grp          text NOT NULL CHECK (grp IN ('ride','delivery')),
  seats        int,
  bags         int,
  max_kg       int,
  base_cents   int NOT NULL CHECK (base_cents >= 0),
  per_km_cents int NOT NULL CHECK (per_km_cents >= 0),
  description  text,
  example      text,
  sort         int NOT NULL DEFAULT 0,
  active       boolean NOT NULL DEFAULT true
);

CREATE TABLE vehicles (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ride_class text NOT NULL REFERENCES ride_classes(key),
  make_model text NOT NULL,
  colour     text NOT NULL,
  plate      text NOT NULL UNIQUE,
  year       int,
  seats      int NOT NULL DEFAULT 4,
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX vehicles_one_active_per_driver ON vehicles (driver_id) WHERE active;

CREATE TABLE vehicle_documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id  uuid NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('registration','roadworthy','insurance','operating_licence')),
  storage_key text,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  expires_on  date,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE camera_installs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id   uuid NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  serial       text NOT NULL,
  installed_at timestamptz NOT NULL DEFAULT now(),
  verified     boolean NOT NULL DEFAULT false
);

CREATE TABLE dress_code_acks (
  driver_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version         int NOT NULL,
  acknowledged_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (driver_id, version)
);

-- Online/offline history (the live position is in Redis; see docs/ARCHITECTURE.md).
CREATE TABLE driver_status_log (
  id        bigserial PRIMARY KEY,
  driver_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status    text NOT NULL CHECK (status IN ('online','offline')),
  location  geography(Point,4326),
  at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX driver_status_log_idx ON driver_status_log (driver_id, at DESC);

-- Last known state, mirrored from Redis so dispatch survives a Redis restart.
CREATE TABLE driver_presence (
  driver_id   uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  online      boolean NOT NULL DEFAULT false,
  location    geography(Point,4326),
  heading     real,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX driver_presence_geo_idx ON driver_presence USING gist (location) WHERE online;
