-- FUO Rides · 017 late-cancellation and no-show fees (as riders know them from other apps).
-- Rider cancels more than cancel_free_s after a driver accepted, or once the driver is waiting: cancel_fee_cents.
-- Driver waited no_show_wait_s at pickup and the rider did not come: the same fee. The driver gets it less FUO's commission.
-- A driver who drops a trip for any other reason sends it back to the search; the rider is not charged.
ALTER TABLE trips ADD COLUMN cancel_fee_cents int NOT NULL DEFAULT 0 CHECK (cancel_fee_cents >= 0);
-- The amounts are platform_settings rows (seeded; defaults in apps/api/src/modules/trips/service.ts cancelRules).
