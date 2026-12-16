-- FUO Rides · 032 dynamic pricing engine
-- Cities with their own currency, time zone, tax and versioned pricing rules; H3 demand zones recalculated every
-- minute; manual overrides and emergency surge suspension; and the pricing audit trail on every quote.
-- All amounts in cents of the city's currency. The rules themselves live in pricing_rule_versions.rules (jsonb),
-- validated by the API (src/modules/pricing/dynamic.ts) before a version can be saved or published.

CREATE TABLE pricing_cities (
  key        text PRIMARY KEY,
  name       text NOT NULL,
  country    char(2) NOT NULL,
  currency   char(3) NOT NULL,
  timezone   text NOT NULL,
  center     geography(Point,4326),       -- NULL for the 'default' fallback city
  radius_m   int,
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pricing_cities_center_idx ON pricing_cities USING gist (center);

-- Version-controlled rules: one published version per city at a time; drafts are edited, then published by a
-- different person (four-eyes). Older versions stay (retired) so any quote can be traced and rolled back to.
CREATE TABLE pricing_rule_versions (
  id           serial PRIMARY KEY,
  city_key     text NOT NULL REFERENCES pricing_cities(key),
  version      int NOT NULL,
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','retired')),
  rules        jsonb NOT NULL,
  notes        text,
  based_on     int REFERENCES pricing_rule_versions(id),
  created_by   uuid REFERENCES users(id),
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (city_key, version)
);
CREATE UNIQUE INDEX pricing_one_live_idx ON pricing_rule_versions (city_key) WHERE status = 'published';

-- Live state of each H3 demand zone (resolution 8, ~0.7 km²), rewritten by the demand job every 60 s.
CREATE TABLE demand_zones (
  cell            text PRIMARY KEY,
  city_key        text NOT NULL REFERENCES pricing_cities(key),
  requests        int NOT NULL DEFAULT 0,       -- unique riders asking for a price in the last window (zone + neighbours)
  drivers         int NOT NULL DEFAULT 0,       -- free, online drivers with a good GPS fix (zone + neighbours)
  unfulfilled     int NOT NULL DEFAULT 0,       -- requests that found no driver in the last window
  pickup_eta_s    int,                          -- average offered pickup time in the last window
  pressure        numeric(8,3) NOT NULL DEFAULT 0,   -- this minute's reading
  pressure_avg    numeric(8,3) NOT NULL DEFAULT 0,   -- rolling (exponentially weighted) average used for the tier
  tier            text NOT NULL DEFAULT 'normal',
  multiplier      numeric(4,2) NOT NULL DEFAULT 1.00,
  tier_changed_at timestamptz NOT NULL DEFAULT now(),
  guards          jsonb NOT NULL DEFAULT '{}',  -- which protections acted (too few riders, supply drop, ...)
  forecast        jsonb NOT NULL DEFAULT '{}',  -- expected requests next hour; peak hours feed ONLY this
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX demand_zones_city_idx ON demand_zones (city_key, updated_at);

-- One row per zone per minute while the zone is active: trends, forecasting and the heat map.
CREATE TABLE demand_zone_history (
  cell        text NOT NULL,
  at          timestamptz NOT NULL,
  requests    int NOT NULL,
  drivers     int NOT NULL,
  unfulfilled int NOT NULL,
  pickup_eta_s int,
  pressure    numeric(8,3) NOT NULL,
  tier        text NOT NULL,
  multiplier  numeric(4,2) NOT NULL,
  PRIMARY KEY (cell, at)
);
CREATE INDEX demand_zone_history_at_idx ON demand_zone_history (at);

-- Emergency surge suspension and manual tier overrides. Scope: everywhere, one city, or one zone. Always expire.
CREATE TABLE pricing_overrides (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope        text NOT NULL CHECK (scope IN ('all','city','zone')),
  city_key     text REFERENCES pricing_cities(key),
  cell         text,
  action       text NOT NULL CHECK (action IN ('suspend_surge','set_tier')),
  tier         text,
  reason       text NOT NULL,
  starts_at    timestamptz NOT NULL DEFAULT now(),
  ends_at      timestamptz NOT NULL,
  created_by   uuid NOT NULL REFERENCES users(id),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope = 'city') = (city_key IS NOT NULL)),
  CHECK ((scope = 'zone') = (cell IS NOT NULL)),
  CHECK ((action = 'set_tier') = (tier IS NOT NULL))
);
CREATE INDEX pricing_overrides_live_idx ON pricing_overrides (ends_at) WHERE cancelled_at IS NULL;

-- Pricing audit trail on every quote: rule version, zone, tier, and every step of the calculation.
ALTER TABLE quotes ADD COLUMN city_key text REFERENCES pricing_cities(key);
ALTER TABLE quotes ADD COLUMN rule_version_id int REFERENCES pricing_rule_versions(id);
ALTER TABLE quotes ADD COLUMN currency char(3);
ALTER TABLE quotes ADD COLUMN h3_cell text;
ALTER TABLE quotes ADD COLUMN demand_tier text;
ALTER TABLE quotes ADD COLUMN demand_multiplier numeric(4,2);
ALTER TABLE quotes ADD COLUMN price_detail jsonb;
ALTER TABLE quotes ADD COLUMN price_sig text;          -- HMAC of id, amounts and expiry, checked when booking

-- The same on the trip, for reporting (profitability per category and zone) and for pricing changes on the way
-- (a new destination is priced with the version and demand level that were locked at booking).
ALTER TABLE trips ADD COLUMN city_key text;
ALTER TABLE trips ADD COLUMN rule_version_id int;
ALTER TABLE trips ADD COLUMN h3_cell text;
ALTER TABLE trips ADD COLUMN demand_tier text;
ALTER TABLE trips ADD COLUMN demand_multiplier numeric(4,2);
CREATE INDEX trips_h3_cell_idx ON trips (h3_cell, requested_at);

-- Cities. 'default' prices any pickup outside the listed cities (South Africa, rand, Johannesburg time, 15% VAT).
INSERT INTO pricing_cities (key, name, country, currency, timezone, center, radius_m) VALUES
  ('default', 'Everywhere else', 'ZA', 'ZAR', 'Africa/Johannesburg', NULL, NULL),
  ('jhb', 'Johannesburg', 'ZA', 'ZAR', 'Africa/Johannesburg', 'SRID=4326;POINT(28.0473 -26.2041)', 45000),
  ('pta', 'Pretoria', 'ZA', 'ZAR', 'Africa/Johannesburg', 'SRID=4326;POINT(28.1881 -25.7479)', 35000),
  ('cpt', 'Cape Town', 'ZA', 'ZAR', 'Africa/Johannesburg', 'SRID=4326;POINT(18.4241 -33.9249)', 45000),
  ('dbn', 'Durban', 'ZA', 'ZAR', 'Africa/Johannesburg', 'SRID=4326;POINT(31.0218 -29.8587)', 40000);

-- Version 1 of the default rules: an empty object means "the built-in defaults" (DEFAULT_CITY_RULES in
-- src/modules/pricing/dynamic.ts): 20% commission from the platform setting, no competitor benchmarks yet
-- (FUO must enter observed prices; none are invented), the six demand levels from the pricing brief.
INSERT INTO pricing_rule_versions (city_key, version, status, rules, notes, published_at)
  VALUES ('default', 1, 'published', '{}', 'Built-in defaults', now());
