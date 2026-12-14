CREATE TABLE query_filter_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  filter_id uuid NOT NULL REFERENCES query_saved_filters ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('all','public','user','group','project','role')),
  user_id uuid REFERENCES users ON DELETE CASCADE,
  group_id uuid REFERENCES permission_groups ON DELETE CASCADE,
  project_id uuid REFERENCES projects ON DELETE CASCADE,
  role_id text REFERENCES permission_roles ON DELETE CASCADE,
  can_edit boolean NOT NULL DEFAULT false,
  CHECK ((kind='user')=(user_id IS NOT NULL)),
  CHECK ((kind='group')=(group_id IS NOT NULL)),
  CHECK ((kind='role')=(role_id IS NOT NULL)),
  CHECK (kind NOT IN ('project','role') OR project_id IS NOT NULL),
  CHECK (project_id IS NULL OR kind IN ('project','role','public')),
  CHECK (kind<>'public' OR NOT can_edit),
  UNIQUE NULLS NOT DISTINCT (filter_id,kind,user_id,group_id,project_id,role_id)
);
