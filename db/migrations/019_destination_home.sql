-- FUO Rides · 019 driver "heading home" filter (as in other apps): while set, the driver is only offered trips
-- that end closer to that place than they start. Twice a day, so it cannot be used to cherry-pick.
ALTER TABLE driver_profiles ADD COLUMN heading_home geography(Point, 4326),
                            ADD COLUMN heading_home_address text,
                            ADD COLUMN heading_home_day date,
                            ADD COLUMN heading_home_uses int NOT NULL DEFAULT 0;
