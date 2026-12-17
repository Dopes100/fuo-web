-- FUO is cashless. Remove the admin setting that could turn cash on,
-- and make the database refuse cash trips and cash payment methods.
DELETE FROM platform_settings WHERE key = 'cash_enabled';

ALTER TABLE trips ADD CONSTRAINT trips_cashless CHECK (pay_cash = false);

ALTER TABLE payment_methods DROP CONSTRAINT payment_methods_kind_check;
ALTER TABLE payment_methods ADD CONSTRAINT payment_methods_kind_check CHECK (kind IN ('card','wallet','corporate','apple_pay','google_pay'));
