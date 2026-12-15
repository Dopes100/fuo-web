-- FUO Rides · 014 parcel security: photo at pickup and drop-off, drop-off code, late-delivery watch
-- Parcel photos use the existing trip_photos table (stage 'before' = at pickup, 'after' = at drop-off).
ALTER TABLE uploads DROP CONSTRAINT uploads_purpose_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_purpose_check CHECK (purpose IN
  ('driver_document','id_document','selfie','recording','lost_item_photo','ticket_attachment','dmc_photo','parcel_photo'));

ALTER TABLE incidents DROP CONSTRAINT incidents_kind_check;
ALTER TABLE incidents ADD CONSTRAINT incidents_kind_check CHECK (kind IN
  ('sos','duress','unsafe','route_deviation','unusual_stop','crash','harassment','other','parcel_late','parcel_dispute'));

-- delivery_code: the receiver gives it to the driver; the trip cannot finish without it.
ALTER TABLE trips ADD COLUMN delivery_code char(4) CHECK (delivery_code ~ '^[0-9]{4}$');
ALTER TABLE trips ADD COLUMN delivery_attempts int NOT NULL DEFAULT 0;
-- Whoever handed the parcel over confirms the pickup photo shows their parcel (or says it does not).
ALTER TABLE trips ADD COLUMN handover_checked jsonb;          -- { ok: bool, by: 'rider'|'sender', at }
-- Late-delivery watch: when it is due, and the "Are you still OK?" / escalation state.
ALTER TABLE trips ADD COLUMN due_at timestamptz;
ALTER TABLE trips ADD COLUMN watch jsonb NOT NULL DEFAULT '{}';
CREATE INDEX trips_parcel_watch_idx ON trips (due_at) WHERE status = 'in_progress' AND due_at IS NOT NULL;
