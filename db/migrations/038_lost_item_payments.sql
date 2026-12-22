-- The lost-item delivery fee is written down as a payment before the card is charged, like every other card payment,
-- so a double tap or a retry never charges it twice. It gets its own purpose.
ALTER TABLE payment_intents DROP CONSTRAINT IF EXISTS payment_intents_purpose_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_purpose_check
  CHECK (purpose IN ('trip','tip','wallet_topup','getaway','cancellation_fee','balance','lost_item'));
