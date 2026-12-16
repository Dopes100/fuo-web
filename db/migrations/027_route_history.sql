-- FUO Rides · 027 route lock history
-- The road the rider first approved is kept for good; later changes are recorded in trip_events.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS route_original jsonb;
