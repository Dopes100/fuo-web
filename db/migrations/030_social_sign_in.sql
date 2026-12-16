-- Sign in with Apple / Google. Each FUO account still has a verified phone number (safety: drivers, SOS, trip contact);
-- an Apple or Google identity is linked to it once, after the phone code, and signs in directly afterwards.
CREATE TABLE user_identities (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider    text NOT NULL CHECK (provider IN ('apple','google')),
  subject     text NOT NULL,                 -- the provider's stable user id ("sub"), never the email
  email       citext,                        -- as given by the provider at link time (may be an Apple relay address)
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  UNIQUE (provider, subject),
  UNIQUE (user_id, provider)
);
CREATE INDEX user_identities_user ON user_identities (user_id);
