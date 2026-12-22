-- An email address signs in (emailed sign-in code) only once its owner has confirmed it with the code sent to it,
-- or Apple/Google said it is verified. An address typed into a profile is kept (receipts) but cannot sign in, and an
-- address nobody has confirmed does not block its real owner from adding it to their own account.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;

-- Existing addresses that count as confirmed: staff accounts (set up by FUO) and addresses Apple/Google verified.
UPDATE users u SET email_verified_at = now()
 WHERE u.email IS NOT NULL AND u.email_verified_at IS NULL
   AND (EXISTS (SELECT 1 FROM credentials c WHERE c.user_id = u.id)
        OR EXISTS (SELECT 1 FROM user_identities x WHERE x.user_id = u.id AND x.email = u.email));
