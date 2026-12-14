CREATE TABLE workflow_schemes (
  project_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  version integer NOT NULL DEFAULT 1,
  live jsonb NOT NULL,
  draft jsonb
);
ALTER TABLE issues ADD COLUMN workflow_resolution text CHECK
  (workflow_resolution IN ('done','wont_do','duplicate','cannot_reproduce'));

CREATE FUNCTION workflow_init(project uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO workflow_schemes(project_id,live)
  SELECT project,jsonb_build_object('statuses',
    jsonb_agg(jsonb_build_object('id',id,'name',name,'category',category,
      'color',CASE category WHEN 'todo' THEN '#64748b' WHEN 'done' THEN '#14835e' ELSE '#2563eb' END) ORDER BY position),
    'workflows',jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'name','Основной процесс',
      'typeIds','[]'::jsonb,'initialStatusId',(array_agg(id ORDER BY is_default DESC,position))[1],
      'statusIds',jsonb_agg(id ORDER BY position),'transitions',
      jsonb_agg(jsonb_build_object('from',null,'to',id,'name',name) ORDER BY position))))
  FROM issue_statuses WHERE project_id=project;
$$;
SELECT workflow_init(id) FROM projects;
CREATE FUNCTION workflow_new_project() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM workflow_init(NEW.id);
  RETURN NEW;
END;
$$;
-- PostgreSQL runs this after init_project_issue_options in trigger-name order.
CREATE TRIGGER workflow_project_created AFTER INSERT ON projects
  FOR EACH ROW EXECUTE FUNCTION workflow_new_project();
