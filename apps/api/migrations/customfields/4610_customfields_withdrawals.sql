-- A source of a project can close a field it showed before. The field and everything stored in it is then hidden in that
-- project, and returns when the source shows the field again. A field that also holds values entered in Taskcup is shown
-- again once only those are left; what it held before closed_at stays out of sight. The record outlives the field: what a
-- deleted field left in the history stays hidden. Owned: the project is the only one that has the field.
CREATE TABLE customfield_withdrawals (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  field_id uuid NOT NULL,
  closed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  hidden boolean NOT NULL,
  owned boolean NOT NULL,
  PRIMARY KEY (project_id,field_id)
);
CREATE INDEX customfield_withdrawals_field ON customfield_withdrawals(field_id);

-- Issues without a value that nobody vouches for: the source took it away, or the issue arrived while the field was hidden. It
-- stays unknown until the source answers or a person enters a value or an empty one. Arrived: nobody could fill the field, so
-- once it is in sight again the value is empty, unless a working connection that names the field brought the issue.
CREATE TABLE customfield_unknown_values (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  field_id uuid NOT NULL REFERENCES customfield_definitions ON DELETE CASCADE,
  arrived boolean NOT NULL DEFAULT false,
  PRIMARY KEY (issue_id,field_id)
);
CREATE INDEX customfield_unknown_values_field ON customfield_unknown_values(field_id);

-- An issue that moves to another project leaves its doubts behind for the fields in sight there.
CREATE FUNCTION customfield_note_arrival() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    DELETE FROM customfield_unknown_values u WHERE u.issue_id=NEW.id AND NOT EXISTS (SELECT FROM customfield_withdrawals w
      WHERE w.project_id=NEW.project_id AND w.field_id=u.field_id AND w.hidden);
  END IF;
  INSERT INTO customfield_unknown_values(issue_id,field_id,arrived)
    SELECT NEW.id,d.id,true FROM customfield_withdrawals w JOIN customfield_definitions d ON d.id=w.field_id
    WHERE w.project_id=NEW.project_id AND w.hidden
      AND NOT EXISTS (SELECT FROM customfield_values v WHERE v.issue_id=NEW.id AND v.field_id=d.id)
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER customfield_issue_arrives AFTER INSERT ON issues FOR EACH ROW EXECUTE FUNCTION customfield_note_arrival();
CREATE TRIGGER customfield_issue_moves_in AFTER UPDATE OF project_id ON issues FOR EACH ROW
  WHEN (OLD.project_id<>NEW.project_id) EXECUTE FUNCTION customfield_note_arrival();

-- Rules that came with an archive or a template, where the field they name was closed. They wait until an administrator of the
-- project confirms that they are about its own field, which goes on as before.
CREATE TABLE customfield_unconfirmed_rules (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  field_id uuid NOT NULL REFERENCES customfield_definitions ON DELETE CASCADE,
  PRIMARY KEY (project_id,field_id)
);
CREATE INDEX customfield_unconfirmed_rules_field ON customfield_unconfirmed_rules(field_id);

-- Whether the rules of the project can tell the value of a field in an issue, an empty one included.
CREATE FUNCTION customfield_value_known(field uuid, issue uuid, project uuid)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT NOT EXISTS (SELECT FROM customfield_unconfirmed_rules r WHERE r.project_id=project AND r.field_id=field)
    AND (NOT EXISTS (SELECT FROM customfield_unknown_values u WHERE u.issue_id=issue AND u.field_id=field)
      OR EXISTS (SELECT FROM customfield_values v WHERE v.issue_id=issue AND v.field_id=field))
$$;

-- The field belongs to issues of this type here, in sight or not. The rules of a project also hold for the values it hides.
CREATE FUNCTION customfield_configured(d customfield_definitions, project uuid, issue_type uuid)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT d.kind<>'hidden-switch' AND customfield_applies(d,project,issue_type)
    AND NOT EXISTS (SELECT FROM customfield_configuration_rules r WHERE r.field_id=d.id AND r.hidden
      AND r.configuration_id=customfield_configuration(project,issue_type))
$$;

CREATE OR REPLACE FUNCTION customfield_visible(d customfield_definitions, project uuid, issue_type uuid)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT customfield_configured(d,project,issue_type)
    AND NOT EXISTS (SELECT FROM customfield_withdrawals w WHERE w.project_id=project AND w.field_id=d.id AND w.hidden)
$$;

-- Whether the history of an issue in this project hides a field, also after the field itself is gone.
CREATE FUNCTION customfield_closed(field text, project uuid)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT EXISTS (SELECT FROM customfield_withdrawals w WHERE w.hidden AND (w.project_id=project OR w.owned)
    AND w.field_id=CASE WHEN pg_input_is_valid(field,'uuid') THEN field::uuid END)
$$;

CREATE OR REPLACE FUNCTION customfield_history_snapshot(
  snapshot jsonb, project uuid, issue_type uuid, readable_projects text[]
)
RETURNS jsonb LANGUAGE sql STABLE PARALLEL SAFE AS $$
  WITH parsed AS (
    SELECT CASE WHEN jsonb_typeof(snapshot)='string' AND pg_input_is_valid(snapshot#>>'{}','jsonb')
      THEN (snapshot#>>'{}')::jsonb END AS value
  )
  SELECT CASE WHEN jsonb_typeof(value)='array' THEN
    to_jsonb(coalesce((
      SELECT jsonb_agg(entry ORDER BY ordinal)::text
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(value)='array' THEN value ELSE '[]'::jsonb END)
        WITH ORDINALITY h(entry,ordinal)
      LEFT JOIN customfield_definitions d ON d.id=CASE WHEN pg_input_is_valid(entry->>'id','uuid')
        THEN (entry->>'id')::uuid END
      WHERE coalesce(entry->>'kind','')<>'hidden-switch'
        AND (d.id IS NULL AND NOT customfield_closed(entry->>'id',project) OR customfield_visible(d,project,issue_type))
        AND (coalesce(entry->>'kind',d.kind,'')<>'project' OR entry->>'value' IS NULL
          OR entry->>'value'=ANY(readable_projects))
    ),'[]'))
    ELSE snapshot END
  FROM parsed
$$;
