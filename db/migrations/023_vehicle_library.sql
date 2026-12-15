-- Vehicle library: staff upload one photo per make, model and colour. When a driver registers a car,
-- the app shows the rider the matching photo (with the driver's own plate). If there is no exact match
-- on make, model AND colour, no photo is shown, so the rider is never shown a car of the wrong colour.
CREATE TABLE vehicle_models (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  make         text NOT NULL,
  model        text NOT NULL,
  colour       text NOT NULL CHECK (colour IN ('white','black','silver','grey','red','blue','green','yellow','orange','brown','beige','gold','maroon')),
  aliases      text[] NOT NULL DEFAULT '{}',          -- other names drivers type for this model, e.g. V300, V250 for a V-Class
  ride_class   text REFERENCES ride_classes(key),     -- when set, this photo is the example shown for that class at booking
  image_key    text NOT NULL,                         -- an upload key (purpose vehicle_photo), or seed:<file> for demo photos
  active       boolean NOT NULL DEFAULT true,
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX vehicle_models_one_active ON vehicle_models (lower(make), lower(model), colour) WHERE active;
CREATE INDEX vehicle_models_class ON vehicle_models (ride_class) WHERE active AND ride_class IS NOT NULL;

ALTER TABLE uploads DROP CONSTRAINT uploads_purpose_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_purpose_check CHECK (purpose IN
  ('driver_document','id_document','selfie','recording','lost_item_photo','ticket_attachment','dmc_photo','parcel_photo','company_document','vehicle_photo'));
