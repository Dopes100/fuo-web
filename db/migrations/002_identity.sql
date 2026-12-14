-- FUO Rides · 002 identity: users, roles, credentials, devices, sessions, OTP
CREATE TABLE users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone       text UNIQUE CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),   -- E.164
  email       citext UNIQUE,
  full_name   text NOT NULL DEFAULT '',
  gender      text NOT NULL DEFAULT 'undisclosed' CHECK (gender IN ('female','male','other','undisclosed')),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('pending','active','suspended','banned')),
  locale      text NOT NULL DEFAULT 'en' CHECK (locale IN ('en','zu','af','st','xh')),
  id_verified boolean NOT NULL DEFAULT false,
  rating      numeric(3,2),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (phone IS NOT NULL OR email IS NOT NULL)
);
CREATE TRIGGER users_touch BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Roles are enforced on the server for every protected route (fixes the prototype gap
-- where any signed-in user could open #admin, #security or #corporate).
CREATE TABLE user_roles (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('rider','driver','admin','security','corporate_admin','support','analyst')),
  granted_by uuid REFERENCES users(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role)
);

-- Staff passwords (Argon2id). Riders and drivers sign in with phone OTP.
CREATE TABLE credentials (
  user_id         uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  password_hash   text NOT NULL,
  failed_attempts int NOT NULL DEFAULT 0,
  locked_until    timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE devices (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform     text NOT NULL CHECK (platform IN ('android','ios','web')),
  label        text,
  push_token   text,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX devices_user_idx ON devices (user_id);

-- Refresh tokens: only a SHA-256 hash is stored. Rotation on every refresh; reuse of an
-- old token revokes the whole family (stolen-token detection).
CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id    uuid REFERENCES devices(id) ON DELETE SET NULL,
  family_id    uuid NOT NULL,
  refresh_hash text NOT NULL UNIQUE,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  replaced_by  uuid,
  ip           inet,
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_family_idx ON sessions (family_id);

-- One-time codes: HMAC-SHA256 of the code is stored, never the code. Max 5 attempts, 5 min.
CREATE TABLE otp_challenges (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone        text NOT NULL,
  purpose      text NOT NULL CHECK (purpose IN ('login','verify_phone','step_up')),
  code_hash    text NOT NULL,
  attempts     int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 5,
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz,
  ip           inet,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_phone_idx ON otp_challenges (phone, created_at DESC);
