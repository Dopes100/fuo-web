-- FUO Rides · 022 route lock: the rider chooses the route; leaving it raises the alarm.
-- route_choice  fastest | medium | slowest (the rider's pick; fastest when they did not choose)
-- route_line    the chosen route as [[lat,lng], ...] from the routing provider
-- route_options what was offered, for the record (choice, label, distance, duration, provider)
-- route_watch   the watchdog's state: ok / off / check / confirmed / sos, with times and the incident it raised
ALTER TABLE trips ADD COLUMN IF NOT EXISTS route_choice text CHECK (route_choice IS NULL OR route_choice IN ('fastest','medium','slowest'));
ALTER TABLE trips ADD COLUMN IF NOT EXISTS route_line jsonb;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS route_options jsonb;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS route_watch jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX IF NOT EXISTS trips_route_watch_live ON trips (status) WHERE status = 'in_progress' AND route_line IS NOT NULL;
