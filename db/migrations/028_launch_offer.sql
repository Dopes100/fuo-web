-- Launch offer for new drivers: a lower FUO commission on each driver's first N rides
-- (default 10% on the first 20, so the driver keeps 90%). Settings live in
-- platform_settings 'launch_offer'. The rate is fixed on the trip when the driver accepts.
ALTER TABLE trips
  ADD COLUMN launch_offer     boolean NOT NULL DEFAULT false,  -- this trip used one of the driver's launch rides
  ADD COLUMN standard_fee_bps integer;                         -- the normal rate, kept so it can be restored if the trip moves to another driver

CREATE INDEX trips_launch_offer_idx ON trips (driver_id) WHERE launch_offer;

INSERT INTO platform_settings (key, value, description) VALUES
  ('launch_offer', '{"active": true, "feeBps": 1000, "rides": 20}',
   'Launch offer: FUO commission (feeBps) on each driver''s first N completed rides (rides). Set active false to stop it for new trips.')
ON CONFLICT (key) DO NOTHING;
