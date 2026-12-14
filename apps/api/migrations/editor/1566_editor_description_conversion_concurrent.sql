CREATE INDEX CONCURRENTLY IF NOT EXISTS editor_description_conversion ON issues(project_id,id)
  WHERE NOT description_plain AND (description<>'' OR description_doc->'content'<>'[]'::jsonb);
