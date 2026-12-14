-- taskcup:online
-- Set the insert default separately so existing rows are left untouched.
DO $$
DECLARE
  resource text;
  sequence_name text;
BEGIN
  FOREACH resource IN ARRAY ARRAY['projects','boards','board_sprints','project_components','release_versions',
    'issues','issue_comments','worklog_entries','issue_links'] LOOP
    sequence_name := resource || '_rest_id_seq';
    EXECUTE format('CREATE SEQUENCE %I AS bigint', sequence_name);
    EXECUTE format('ALTER TABLE %I ADD COLUMN rest_id bigint', resource);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN rest_id SET DEFAULT nextval(%L)', resource, sequence_name);
    EXECUTE format('ALTER SEQUENCE %I OWNED BY %I.rest_id', sequence_name, resource);
  END LOOP;
END
$$;
