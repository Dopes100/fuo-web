-- A driver's vehicle is used for trips only after FUO has checked it. A new vehicle, or a change of class, make and
-- model, colour or seats, waits for that check: the driver API clears checked_at, and staff approving the driver set it.
-- Vehicles already on file were accepted when their driver was approved, so they count as checked.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'vehicles' AND column_name = 'checked_at') THEN
    ALTER TABLE vehicles ADD COLUMN checked_at timestamptz, ADD COLUMN checked_by uuid REFERENCES users(id);
    UPDATE vehicles SET checked_at = created_at;
  END IF;
END $$;

-- Danger zones, four-eyes rule: everyone who changed a draft is kept, so none of them can publish it.
ALTER TABLE zone_versions ADD COLUMN IF NOT EXISTS edited_by uuid[] NOT NULL DEFAULT '{}';
