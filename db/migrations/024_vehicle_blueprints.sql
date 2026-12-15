-- Vehicle library blueprints: staff upload ONE photo of a white car and the console repaints it in the
-- other colours. Each painted photo records the white photo it came from, so staff and riders can tell a
-- computer-painted photo from a real one. A real photo always replaces a painted one, never the reverse.
ALTER TABLE vehicle_models ADD COLUMN painted_from uuid REFERENCES vehicle_models(id) ON DELETE SET NULL;
CREATE INDEX vehicle_models_painted_from ON vehicle_models (painted_from) WHERE painted_from IS NOT NULL;
