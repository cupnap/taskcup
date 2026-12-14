ALTER TABLE import_jobs ADD COLUMN remote jsonb;

INSERT INTO import_issue_sources(project_id,source,issue_id)
SELECT i.project_id,'file:'||j.digest||':id:'||substr(m.reference,8),i.id
FROM import_job_matches m
JOIN import_jobs j ON j.id=m.job_id
JOIN issues i ON i.id=m.issue_id
JOIN import_issue_sources s ON s.project_id=i.project_id AND s.issue_id=i.id
  AND s.source=(j.options->>'format')||':'||substr(m.reference,8)
WHERE m.reference LIKE 'source:%' AND j.digest IS NOT NULL
  AND i.created_at BETWEEN j.created_at AND j.updated_at
ON CONFLICT DO NOTHING;
