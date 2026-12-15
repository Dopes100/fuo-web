-- FUO Rides · 016 FUO VIP Escort & Protection bookings.
-- Service type, purpose, booking type (point-to-point, return, hourly, half-day, full-day, multi-day), officers
-- (standard / armed), escort vehicles and additional services live in trips.options.vip (priced in
-- apps/api/src/modules/pricing/vip.ts) and trips.escort.vip (booking mode, provider decision, quotation).
-- Bookings that need a custom quotation, armed protection, an Executive Convoy or an armoured vehicle wait in
-- 'pending_provider' until an approved security company approves (and quotes, where needed).
ALTER TABLE trips DROP CONSTRAINT trips_status_check;
ALTER TABLE trips ADD CONSTRAINT trips_status_check CHECK (status IN
  ('pending_provider','scheduled','requested','offered','accepted','arrived','in_progress','completed','cancelled','no_driver'));
CREATE INDEX trips_pending_provider_idx ON trips (requested_at) WHERE status = 'pending_provider';
