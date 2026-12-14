ALTER TABLE issue_security_schemes ADD COLUMN default_level_id uuid, ADD COLUMN migration_id uuid;
ALTER TABLE issue_security_scheme_levels ADD COLUMN description text NOT NULL DEFAULT '';
ALTER TABLE issue_security_scheme_levels DROP CONSTRAINT issue_security_scheme_levels_scheme_id_name_key;
ALTER TABLE issue_security_scheme_levels ADD CONSTRAINT security_scheme_level_names UNIQUE(scheme_id,name) DEFERRABLE;
ALTER TABLE issue_security_schemes ADD CONSTRAINT security_scheme_default_level
  FOREIGN KEY(id,default_level_id) REFERENCES issue_security_scheme_levels(scheme_id,id) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE project_issue_security_schemes ADD COLUMN migration_id uuid;
ALTER TABLE permission_levels ADD COLUMN retiring boolean NOT NULL DEFAULT false,
  ADD COLUMN replacement_level_id uuid, ADD COLUMN is_default boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT security_level_replacement_shape CHECK (retiring OR replacement_level_id IS NULL),
  ADD CONSTRAINT security_level_default_shape CHECK (NOT is_default OR NOT retiring);
ALTER TABLE permission_levels DROP CONSTRAINT permission_levels_project_id_name_key;
CREATE UNIQUE INDEX active_permission_level_names ON permission_levels(project_id,name) WHERE NOT retiring;
CREATE UNIQUE INDEX default_permission_level ON permission_levels(project_id) WHERE is_default;

CREATE TABLE issue_security_migrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scheme_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES users,
  moves jsonb NOT NULL,
  event jsonb NOT NULL,
  step integer NOT NULL DEFAULT 0,
  cursor uuid,
  processed integer NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','completed','failed')),
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX issue_security_migrations_ready ON issue_security_migrations(ready_at,created_at,id)
  WHERE state IN ('queued','running');

CREATE FUNCTION effective_issue_security_level(level_id uuid) RETURNS uuid LANGUAGE sql STABLE STRICT AS $$
  SELECT CASE WHEN retiring THEN replacement_level_id ELSE id END FROM permission_levels WHERE id=level_id
$$;
