-- Favourite drivers. A rider saves drivers they have ridden with; when one of them is free, suitable for the trip and not
-- much further away than the driver who would be asked anyway, the trip is offered to them first. Every other rule
-- still applies (approval, documents, class, seats, FUO Women, child seat, ...). Riders never see where a favourite
-- driver is or whether they are online.
CREATE TABLE favourite_drivers (
  rider_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  driver_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trip_id    uuid REFERENCES trips(id) ON DELETE SET NULL,   -- the trip the driver was saved from
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (rider_id, driver_id),
  CHECK (rider_id <> driver_id)
);
CREATE INDEX favourite_drivers_driver_idx ON favourite_drivers (driver_id);

-- The rider can turn "offer my trips to my favourite drivers first" off (on by default).
ALTER TABLE rider_profiles ADD COLUMN favourites_first boolean NOT NULL DEFAULT true;

-- The offer went to one of the rider's favourite drivers: the driver sees it, and FUO counts these per trip
-- (only favourite_max_asks of them may jump the normal order).
ALTER TABLE trip_offers ADD COLUMN favourite boolean NOT NULL DEFAULT false;
