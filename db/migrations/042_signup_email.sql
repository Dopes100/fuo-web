-- Website pre-registration with a verified email address (23 December 2026).
-- Everybody who pre-registers gets the "Verify your email" email. This is when they pressed the button in it; empty = not yet.
-- Only verified sign-ups count for the iPhone 18 Pro draw.
ALTER TABLE prelaunch_signups ADD COLUMN email_verified_at timestamptz;
