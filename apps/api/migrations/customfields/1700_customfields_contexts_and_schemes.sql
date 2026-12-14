-- Keep existing definitions as the fallback context. Existing values and option IDs
-- remain valid and require no rewrite of the issue, value or history tables.
ALTER TABLE customfield_definitions DROP CONSTRAINT customfield_definitions_kind_check;
ALTER TABLE customfield_definitions ADD CONSTRAINT customfield_definitions_kind_check CHECK (kind IN (
  'text','textarea','number','date','datetime','select','multiselect','user','users','labels','url','version','versions',
  'cascade','radio','checkboxes','group','groups','project','readonly','hidden-switch'
));
ALTER TABLE customfield_definitions ADD COLUMN description text NOT NULL DEFAULT '';
ALTER TABLE customfield_definitions ADD COLUMN help_text text NOT NULL DEFAULT '';

CREATE TABLE customfield_contexts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_id uuid NOT NULL REFERENCES customfield_definitions ON DELETE CASCADE,
  name text NOT NULL,
  project_ids uuid[] NOT NULL DEFAULT '{}',
  type_ids uuid[] NOT NULL DEFAULT '{}',
  options jsonb NOT NULL DEFAULT '[]',
  default_value jsonb
);
CREATE UNIQUE INDEX customfield_context_name ON customfield_contexts(field_id,lower(name));

CREATE TABLE customfield_configurations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX customfield_configuration_name ON customfield_configurations(lower(name));

CREATE TABLE customfield_configuration_rules (
  configuration_id uuid NOT NULL REFERENCES customfield_configurations ON DELETE CASCADE,
  field_id uuid NOT NULL REFERENCES customfield_definitions ON DELETE CASCADE,
  hidden boolean NOT NULL DEFAULT false,
  required boolean,
  renderer text CHECK (renderer IN ('plain','rich')),
  description text,
  PRIMARY KEY (configuration_id,field_id),
  CHECK (NOT hidden OR required IS DISTINCT FROM true)
);
CREATE INDEX customfield_rules_field ON customfield_configuration_rules(field_id,configuration_id) WHERE hidden;

CREATE TABLE customfield_schemes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  default_configuration_id uuid NOT NULL REFERENCES customfield_configurations
);
CREATE UNIQUE INDEX customfield_scheme_name ON customfield_schemes(lower(name));

-- Scheme mappings follow the managed issue type shared by project-local issue types.
CREATE TABLE customfield_scheme_types (
  scheme_id uuid NOT NULL REFERENCES customfield_schemes ON DELETE CASCADE,
  type_id uuid NOT NULL REFERENCES issue_type_catalogue ON DELETE CASCADE,
  configuration_id uuid NOT NULL REFERENCES customfield_configurations,
  PRIMARY KEY (scheme_id,type_id)
);
CREATE TABLE customfield_project_schemes (
  project_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  scheme_id uuid NOT NULL REFERENCES customfield_schemes
);
CREATE INDEX customfield_project_scheme ON customfield_project_schemes(scheme_id);

CREATE FUNCTION customfield_configuration(project uuid, issue_type uuid)
RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce(t.configuration_id,s.default_configuration_id)
  FROM customfield_project_schemes p JOIN customfield_schemes s ON s.id=p.scheme_id
  LEFT JOIN issue_types local_type ON local_type.id=issue_type AND local_type.project_id=project
  LEFT JOIN customfield_scheme_types t ON t.scheme_id=s.id AND t.type_id=local_type.catalogue_id
  WHERE p.project_id=project
$$;

CREATE FUNCTION customfield_context_matches(projects uuid[], types uuid[], project uuid, issue_type uuid)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT (cardinality(projects)=0 OR project=ANY(projects))
     AND (cardinality(types)=0 OR CASE WHEN issue_type IS NOT NULL THEN issue_type=ANY(types)
       ELSE EXISTS (SELECT FROM issue_types t WHERE t.project_id=project AND t.available AND t.id=ANY(types)) END)
$$;

CREATE FUNCTION customfield_applies(d customfield_definitions, project uuid, issue_type uuid)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT (d.owner_project_id IS NULL OR d.owner_project_id=project)
    AND (customfield_context_matches(d.project_ids,d.type_ids,project,issue_type)
      OR EXISTS (SELECT FROM customfield_contexts c WHERE c.field_id=d.id
        AND customfield_context_matches(c.project_ids,c.type_ids,project,issue_type)))
$$;

CREATE FUNCTION customfield_visible(d customfield_definitions, project uuid, issue_type uuid)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT d.kind<>'hidden-switch' AND customfield_applies(d,project,issue_type)
    AND NOT EXISTS (SELECT FROM customfield_configuration_rules r WHERE r.field_id=d.id AND r.hidden
      AND r.configuration_id=customfield_configuration(project,issue_type))
$$;

-- Old history rows may hold several custom fields in a serialized snapshot.
-- Keep tombstones for deleted fields and redact references outside the reader's scope.
CREATE FUNCTION customfield_history_snapshot(snapshot jsonb, project uuid, issue_type uuid, readable_projects text[])
RETURNS jsonb LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN jsonb_typeof(snapshot)='string' THEN
    to_jsonb(coalesce((
      SELECT jsonb_agg(entry ORDER BY ordinal)::text
      FROM jsonb_array_elements((snapshot#>>'{}')::jsonb) WITH ORDINALITY h(entry,ordinal)
      LEFT JOIN customfield_definitions d ON d.id=CASE WHEN pg_input_is_valid(entry->>'id','uuid')
        THEN (entry->>'id')::uuid END
      WHERE coalesce(entry->>'kind','')<>'hidden-switch'
        AND (d.id IS NULL OR customfield_visible(d,project,issue_type))
        AND (coalesce(entry->>'kind',d.kind,'')<>'project' OR entry->>'value' IS NULL
          OR entry->>'value'=ANY(readable_projects))
    ),'[]'))
  ELSE snapshot END
$$;

-- Renamed or retired option labels keep the scope in which they were valid.
-- Rows created before field schemes use the fallback scope of their existing definition.
ALTER TABLE customfield_option_names DROP CONSTRAINT customfield_option_names_pkey;
ALTER TABLE customfield_option_names ADD COLUMN project_ids uuid[];
ALTER TABLE customfield_option_names ADD COLUMN type_ids uuid[];
-- UUID output is immutable. Hash arrays to stay below PostgreSQL's per-entry B-tree limit.
CREATE FUNCTION customfield_scope_hash(ids uuid[]) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$ SELECT md5(ids::text) $$;
CREATE UNIQUE INDEX customfield_option_name_scope ON customfield_option_names(
  field_id,option_id,name,customfield_scope_hash(project_ids),customfield_scope_hash(type_ids)
) NULLS NOT DISTINCT;
