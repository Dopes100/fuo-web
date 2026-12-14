-- FUO Rides · 003 riders, trusted contacts, saved places, family
CREATE TABLE rider_profiles (
  user_id           uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  women_only_pref   boolean NOT NULL DEFAULT false,
  wait_until_inside boolean NOT NULL DEFAULT true,   -- "Wait until inside" (+R10 to driver)
  record_audio      boolean NOT NULL DEFAULT false,
  chat_pref         text NOT NULL DEFAULT 'any' CHECK (chat_pref IN ('any','quiet','chatty')),
  pass_active_until timestamptz,                     -- FUO Pass (10% off rides)
  loyalty_points    int NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE trusted_contacts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  phone         text NOT NULL,
  notify_on_sos boolean NOT NULL DEFAULT true,
  share_trips   boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX trusted_contacts_user_idx ON trusted_contacts (user_id);

CREATE TABLE saved_places (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label      text NOT NULL,
  address    text NOT NULL,
  location   geography(Point,4326) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE family_members (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  linked_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  name           text NOT NULL,
  relation       text,
  phone          text,
  is_teen        boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- Public places catalogue (search suggestions, airport detection, pickup points).
CREATE TABLE places (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key        text UNIQUE NOT NULL,
  name       text NOT NULL,
  area       text,
  keywords   text NOT NULL DEFAULT '',
  featured   boolean NOT NULL DEFAULT false,
  location   geography(Point,4326) NOT NULL
);
CREATE INDEX places_location_idx ON places USING gist (location);
