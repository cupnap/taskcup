UPDATE site_export_project_imports
SET moves=moves || jsonb_build_array(jsonb_build_object('projectId',project_id,'stage','apply'))
WHERE state IN ('queued','running') AND installed_revision IS NULL AND step=0
  AND moves->0->>'stage'='workflow'
  AND NOT moves @> '[{"stage":"apply"}]'::jsonb;
