-- FUO Rides · 008 safety: SOS, incidents, response units, recordings, safe places, risk zones
CREATE SEQUENCE incident_ref_seq START 1044;   -- prototype seed ends at INC-1043

CREATE TABLE incidents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref             text UNIQUE NOT NULL DEFAULT ('INC-' || nextval('incident_ref_seq')),
  trip_id         uuid REFERENCES trips(id),
  reporter_id     uuid REFERENCES users(id),
  reporter_role   text,
  kind            text NOT NULL CHECK (kind IN ('sos','duress','unsafe','route_deviation','unusual_stop','crash','harassment','other')),
  severity        int NOT NULL DEFAULT 3 CHECK (severity BETWEEN 1 AND 5),   -- 5 = life-threatening
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','dispatched','resolved','false_alarm')),
  silent          boolean NOT NULL DEFAULT false,
  location        geography(Point,4326),
  description     text,
  acknowledged_by uuid REFERENCES users(id),
  acknowledged_at timestamptz,
  resolved_by     uuid REFERENCES users(id),
  resolved_at     timestamptz,
  resolution      text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX incidents_open_idx ON incidents (created_at DESC) WHERE status NOT IN ('resolved','false_alarm');

CREATE TABLE incident_events (
  id          bigserial PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  type        text NOT NULL,
  actor_id    uuid,
  data        jsonb NOT NULL DEFAULT '{}',
  at          timestamptz NOT NULL DEFAULT now()
);

-- Raw SOS presses. client_ref makes retries from a phone with bad signal idempotent.
CREATE TABLE sos_alerts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES incidents(id),
  user_id     uuid NOT NULL REFERENCES users(id),
  trip_id     uuid REFERENCES trips(id),
  location    geography(Point,4326),
  accuracy_m  real,
  client_ref  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_ref)
);

CREATE TABLE response_units (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  callsign   text UNIQUE NOT NULL,
  kind       text NOT NULL DEFAULT 'armed_response' CHECK (kind IN ('armed_response','patrol','medical','tow')),
  provider   text,                  -- contracted security company
  status     text NOT NULL DEFAULT 'available' CHECK (status IN ('available','dispatched','offline')),
  location   geography(Point,4326),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX response_units_geo_idx ON response_units USING gist (location);

CREATE TABLE dispatches (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id   uuid NOT NULL REFERENCES incidents(id),
  unit_id       uuid NOT NULL REFERENCES response_units(id),
  status        text NOT NULL DEFAULT 'en_route' CHECK (status IN ('en_route','on_scene','stood_down')),
  distance_m    int,
  dispatched_by uuid REFERENCES users(id),
  dispatched_at timestamptz NOT NULL DEFAULT now(),
  arrived_at    timestamptz
);

CREATE TABLE recordings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id         uuid REFERENCES trips(id),
  incident_id     uuid REFERENCES incidents(id),
  uploader_id     uuid NOT NULL REFERENCES users(id),
  kind            text NOT NULL CHECK (kind IN ('audio','video','photo')),
  storage_key     text NOT NULL,
  sha256          char(64) NOT NULL,     -- evidence integrity
  retention_until timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE safe_places (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name     text NOT NULL,
  kind     text NOT NULL CHECK (kind IN ('police','fuel_24h','hospital','mall_security')),
  open_24h boolean NOT NULL DEFAULT true,
  location geography(Point,4326) NOT NULL
);
CREATE INDEX safe_places_geo_idx ON safe_places USING gist (location);

-- Hotspots. Published in versions; analysts draft, a second person publishes.
CREATE TABLE zone_versions (
  id           serial PRIMARY KEY,
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','retired')),
  notes        text,
  created_by   uuid REFERENCES users(id),
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE risk_zones (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id     int NOT NULL REFERENCES zone_versions(id),
  key            text NOT NULL,
  label          text NOT NULL,
  kind           text NOT NULL DEFAULT 'crime' CHECK (kind IN ('crime','demand')),
  severity       int NOT NULL DEFAULT 3 CHECK (severity BETWEEN 1 AND 5),
  area           geography(Polygon,4326) NOT NULL,
  amber_buffer_m int NOT NULL DEFAULT 1500,    -- prototype AMB = 15 grid units = 1.5 km
  report_count   int NOT NULL DEFAULT 0,
  night_only     boolean NOT NULL DEFAULT false,
  UNIQUE (version_id, key)
);
CREATE INDEX risk_zones_area_idx ON risk_zones USING gist (area);

-- Driver / rider / patrol reports that analysts review into zones.
CREATE TABLE risk_reports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id uuid NOT NULL REFERENCES users(id),
  category    text NOT NULL CHECK (category IN ('smash_and_grab','hijacking','robbery','roadblock','unsafe_area','other')),
  note        text,
  location    geography(Point,4326) NOT NULL,
  status      text NOT NULL DEFAULT 'new' CHECK (status IN ('new','accepted','rejected')),
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_reports_geo_idx ON risk_reports USING gist (location);

-- Demand heat map: requests per ~600 m cell (geohash-6) per 15-minute window.
CREATE TABLE demand_cells (
  cell           text NOT NULL,
  window_start   timestamptz NOT NULL,
  requests       int NOT NULL DEFAULT 0,
  unfulfilled    int NOT NULL DEFAULT 0,
  PRIMARY KEY (cell, window_start)
);
