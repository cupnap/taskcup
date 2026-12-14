ALTER TABLE customfield_definitions DROP CONSTRAINT customfield_definitions_kind_check;
ALTER TABLE customfield_definitions ADD CONSTRAINT customfield_definitions_kind_check
  CHECK (kind IN ('text','textarea','number','date','datetime','select','multiselect','user','users','labels','url','version','versions'));

-- Keep past names resolvable for history after a rename, merge or deletion.
CREATE TABLE release_version_names (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  id uuid NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (project_id,id,name)
);
CREATE INDEX release_version_names_lookup ON release_version_names(lower(name),project_id);
CREATE INDEX release_version_names_id ON release_version_names(id,project_id);

INSERT INTO release_version_names(project_id,id,name)
  SELECT project_id,id,name FROM release_versions;

CREATE FUNCTION remember_release_version_name() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO release_version_names(project_id,id,name) VALUES(NEW.project_id,NEW.id,NEW.name)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END
$$;

CREATE TRIGGER release_version_names_after_change
AFTER INSERT OR UPDATE OF name ON release_versions
FOR EACH ROW EXECUTE FUNCTION remember_release_version_name();

-- The resulting NULL removes the whole picker value or default.
CREATE FUNCTION customfield_rebase_version(value jsonb, source uuid, target uuid)
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE jsonb_typeof(value)
    WHEN 'string' THEN CASE WHEN value #>> '{}' = source::text THEN to_jsonb(target) ELSE value END
    WHEN 'array' THEN (
      SELECT jsonb_agg(id ORDER BY position) FROM (
        SELECT id,min(ord) position FROM (
          SELECT CASE WHEN item.id=source::text THEN target::text ELSE item.id END AS id,item.ord
          FROM jsonb_array_elements_text(value) WITH ORDINALITY AS item(id,ord)
        ) replaced WHERE id IS NOT NULL GROUP BY id
      ) distinct_ids
    )
  END
$$;
