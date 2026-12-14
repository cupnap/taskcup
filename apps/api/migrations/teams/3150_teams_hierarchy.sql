CREATE TABLE issue_hierarchy_levels (
  level smallint PRIMARY KEY CHECK (level BETWEEN -1 AND 31),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120)
);
INSERT INTO issue_hierarchy_levels(level,name) VALUES (-1,'Subtask'),(0,'Story'),(1,'Epic');
CREATE TABLE issue_hierarchy_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1
);
INSERT INTO issue_hierarchy_settings DEFAULT VALUES;

ALTER TABLE issue_type_catalogue ADD COLUMN hierarchy_override smallint REFERENCES issue_hierarchy_levels(level);
ALTER TABLE issue_type_catalogue ADD COLUMN hierarchy_level smallint GENERATED ALWAYS AS (
  coalesce(hierarchy_override, CASE level WHEN 'subtask' THEN -1 WHEN 'epic' THEN 1 ELSE 0 END)
) STORED;
ALTER TABLE issue_types ADD COLUMN hierarchy_level smallint NOT NULL DEFAULT 0;
UPDATE issue_types SET hierarchy_level=CASE WHEN subtask THEN -1 WHEN epic THEN 1 ELSE 0 END;
CREATE INDEX issue_types_hierarchy_level ON issue_types(hierarchy_level,id);

CREATE FUNCTION issue_type_copy_hierarchy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT c.hierarchy_level INTO STRICT NEW.hierarchy_level FROM issue_type_catalogue c WHERE id=NEW.catalogue_id;
  NEW.subtask := NEW.hierarchy_level=-1;
  NEW.epic := NEW.hierarchy_level=1;
  RETURN NEW;
END;
$$;
CREATE TRIGGER issue_type_hierarchy BEFORE INSERT OR UPDATE OF catalogue_id,epic,subtask,hierarchy_level ON issue_types
  FOR EACH ROW EXECUTE FUNCTION issue_type_copy_hierarchy();

CREATE FUNCTION issue_type_apply_hierarchy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.hierarchy_level <> OLD.hierarchy_level THEN
    UPDATE issue_types SET hierarchy_level=NEW.hierarchy_level WHERE catalogue_id=NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER issue_catalogue_hierarchy AFTER UPDATE OF hierarchy_override ON issue_type_catalogue
  FOR EACH ROW EXECUTE FUNCTION issue_type_apply_hierarchy();

ALTER TABLE issues DROP CONSTRAINT issues_project_id_parent_id_fkey;
ALTER TABLE issues ADD CONSTRAINT issues_parent_id_fkey
  FOREIGN KEY (parent_id) REFERENCES issues(id) ON DELETE SET NULL NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.issues.parent_fk','issues','issues_parent_id_fkey');
