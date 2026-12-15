-- FUO Rides · 020 commission is 20% (driver keeps 80%).
-- Databases seeded before this change hold 1800 (18%). Move them to 2000. A value someone set on purpose is left alone.
-- New quotes use the new value; trips already booked keep the fee they were quoted with.
UPDATE platform_settings SET value = '2000'::jsonb, updated_at = now() WHERE key = 'platform_fee_bps' AND value = '1800'::jsonb;
