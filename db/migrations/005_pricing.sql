-- FUO Rides · 005 pricing: rules, zones, quotes
-- Pricing rules ported 1:1 from the prototype (priceOf / fareOf / hireQ). Amounts in cents.
CREATE TABLE price_rules (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  description text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Service areas and fixed-fare zones (airport). Polygons in WGS84.
CREATE TABLE zones (
  id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key    text UNIQUE NOT NULL,
  name   text NOT NULL,
  kind   text NOT NULL CHECK (kind IN ('airport','service_area')),
  area   geography(Polygon,4326) NOT NULL,
  active boolean NOT NULL DEFAULT true
);
CREATE INDEX zones_area_idx ON zones USING gist (area);

-- A quote locks the price the rider saw for 10 minutes. The trip is billed from the quote,
-- never recalculated afterwards, so the rider pays exactly what was shown.
CREATE TABLE quotes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id         uuid NOT NULL REFERENCES users(id),
  ride_class       text NOT NULL REFERENCES ride_classes(key),
  pax              int NOT NULL DEFAULT 1,
  stops            jsonb NOT NULL,          -- [{lat,lng,address}], first = pickup, last = drop-off
  options          jsonb NOT NULL DEFAULT '{}',
  hire             jsonb,                   -- {days,hoursPerDay,overnight}
  distance_m       int NOT NULL,
  duration_s       int NOT NULL,
  route_polyline   text,
  breakdown        jsonb NOT NULL,          -- every line the rider sees
  total_cents      bigint NOT NULL CHECK (total_cents >= 0),
  platform_fee_bps int NOT NULL CHECK (platform_fee_bps BETWEEN 0 AND 10000),
  expires_at       timestamptz NOT NULL,
  used_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quotes_rider_idx ON quotes (rider_id, created_at DESC);

-- Reserved for tolls / airport levies (none charged at launch; nothing is added silently).
CREATE TABLE surcharges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key         text UNIQUE NOT NULL,
  name        text NOT NULL,
  amount_cents int NOT NULL,
  zone_id     uuid REFERENCES zones(id),
  active      boolean NOT NULL DEFAULT false
);
