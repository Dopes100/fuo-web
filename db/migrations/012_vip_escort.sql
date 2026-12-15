-- FUO VIP Escort: a FUO escort vehicle follows the client's own car.
-- Price: R45 per km for each escort vehicle (1-3), no base fare. See apps/api/src/modules/pricing/rules.ts.
UPDATE ride_classes SET sort = sort + 1 WHERE sort > 8 AND key <> 'escort';
INSERT INTO ride_classes (key, name, grp, seats, bags, max_kg, base_cents, per_km_cents, description, example, sort)
VALUES ('escort', 'FUO VIP Escort', 'ride', 4, 3, NULL, 0, 4500, 'Escort vehicle follows your car · R45/km each', 'Mercedes-Benz V-Class', 9)
ON CONFLICT (key) DO NOTHING;
ALTER TABLE trips ADD COLUMN escort jsonb;   -- {car, registration, vehicles}
