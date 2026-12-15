-- Profile photo: a driver uploads a clear photo of their face. The rider sees it (with the car photo and the
-- number plate) once that driver accepts their trip, so they can check who is picking them up.
ALTER TABLE users ADD COLUMN photo_key text REFERENCES uploads(key) ON DELETE SET NULL;

ALTER TABLE uploads DROP CONSTRAINT uploads_purpose_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_purpose_check CHECK (purpose IN
  ('driver_document','id_document','selfie','recording','lost_item_photo','ticket_attachment','dmc_photo','parcel_photo','company_document','vehicle_photo','profile_photo'));
