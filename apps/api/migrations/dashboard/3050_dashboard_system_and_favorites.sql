ALTER TABLE dashboards ALTER COLUMN owner_id DROP NOT NULL;
ALTER TABLE dashboards ADD CONSTRAINT dashboards_system_owner CHECK (
  (id = 'd54833de-11c5-4016-a02e-ff7424ebd266' AND owner_id IS NULL AND share_kind IN ('all', 'public') AND project_id IS NULL AND group_id IS NULL)
  OR (id <> 'd54833de-11c5-4016-a02e-ff7424ebd266' AND owner_id IS NOT NULL)
) NOT VALID;

-- The widget is initialized when the compatibility trigger is in place.
INSERT INTO dashboards(id, name, share_kind) VALUES (
  'd54833de-11c5-4016-a02e-ff7424ebd266', 'System dashboard', 'all'
);

CREATE TABLE dashboard_favorites (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  dashboard_id uuid NOT NULL REFERENCES dashboards ON DELETE CASCADE,
  PRIMARY KEY (user_id, dashboard_id)
);

CREATE INDEX dashboard_favorites_by_dashboard ON dashboard_favorites(dashboard_id);
