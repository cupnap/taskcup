ALTER TABLE site_export_project_import_workspace
  DROP CONSTRAINT site_export_project_import_workspace_job_id_fkey,
  ADD CONSTRAINT site_export_project_import_workspace_job_id_fkey FOREIGN KEY(job_id)
    REFERENCES site_export_project_imports(id) DEFERRABLE INITIALLY DEFERRED;

-- The old worker had committed no imported rows until installed_revision was written.
WITH pending AS (
  SELECT j.id,j.project_id,j.installed_revision,j.total,j.moves,u.id AS upload_id,u.header
  FROM site_export_project_imports j LEFT JOIN site_export_project_uploads u ON u.job_id=j.id
  WHERE j.state IN ('queued','running') AND j.moves->0->>'stage' IN ('prepare','workflow')
), plan AS (
  SELECT p.id,p.installed_revision,
    CASE WHEN p.installed_revision IS NOT NULL THEN jsonb_build_array(jsonb_build_object('projectId',p.project_id,'stage','initialize'))
    WHEN p.upload_id IS NULL THEN
      jsonb_build_array(jsonb_build_object('projectId',p.project_id,'stage','initialize','securityLevels',
        (SELECT move->'securityLevels' FROM jsonb_array_elements(p.moves) move WHERE move->>'stage'='apply' LIMIT 1)))
      || CASE WHEN p.total>0 THEN jsonb_build_array(jsonb_build_object('projectId',p.project_id,'stage','legacy')) ELSE '[]' END
    ELSE jsonb_build_array(jsonb_build_object('projectId',p.project_id,'stage','initialize','uploadId',p.upload_id,
      'mappings',p.moves->1->'mappings','recount',true))
      || coalesce((SELECT jsonb_agg(jsonb_build_object('projectId',p.project_id,'stage','records','uploadId',p.upload_id,
          'kind','issue','typeIds',level.types) ORDER BY level.hierarchy DESC)
        FROM (SELECT (t->>'level')::integer AS hierarchy,jsonb_agg(t->>'id') AS types
          FROM jsonb_array_elements(p.header->'types') t GROUP BY 1) level),'[]')
      || jsonb_build_array(jsonb_build_object('projectId',p.project_id,'stage','records','uploadId',p.upload_id,'kind','relations'),
        jsonb_build_object('projectId',p.project_id,'stage','records','uploadId',p.upload_id,'kind','attachment'))
    END AS moves
  FROM pending p
)
UPDATE site_export_project_imports j SET moves=plan.moves,cursor=NULL,attempts=0,error_code=NULL,
  step=CASE WHEN plan.installed_revision IS NULL THEN 0 ELSE jsonb_array_length(plan.moves) END,
  processed=CASE WHEN plan.installed_revision IS NULL THEN 0 ELSE j.total END
FROM plan WHERE plan.id=j.id;
