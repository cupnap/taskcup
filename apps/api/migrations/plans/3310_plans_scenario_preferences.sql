ALTER TABLE plan_scenarios ADD COLUMN color text
  CHECK (color IN ('blue','teal','green','amber','red','violet'));

ALTER TABLE plan_saved_views ADD CONSTRAINT plan_saved_view_plan_id UNIQUE (plan_id,id);
ALTER TABLE plans ADD COLUMN default_view_id uuid;
ALTER TABLE plans ADD CONSTRAINT plan_default_view_scope
  FOREIGN KEY (id,default_view_id) REFERENCES plan_saved_views (plan_id,id)
  ON DELETE SET NULL (default_view_id);
