ALTER TABLE issue_links ADD COLUMN plan_source_project_id uuid;

CREATE FUNCTION plans_set_dependency_project() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind='blocks' THEN
    -- Serialize with a move of the source issue, including link imports.
    SELECT project_id INTO NEW.plan_source_project_id FROM issues WHERE id=NEW.source_id FOR SHARE;
  ELSE
    NEW.plan_source_project_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER plans_set_dependency_project BEFORE INSERT OR UPDATE OF source_id,kind ON issue_links
FOR EACH ROW EXECUTE FUNCTION plans_set_dependency_project();

CREATE FUNCTION plans_move_dependency_project() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE issue_links SET plan_source_project_id=NEW.project_id
  WHERE kind='blocks' AND source_id=NEW.id AND plan_source_project_id IS DISTINCT FROM NEW.project_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER plans_move_dependency_project AFTER UPDATE OF project_id ON issues
FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id)
EXECUTE FUNCTION plans_move_dependency_project();

INSERT INTO core_backfills(name,completed_at)
SELECT 'plans.dependency_projects',CASE WHEN EXISTS (SELECT FROM issue_links WHERE kind='blocks') THEN NULL ELSE now() END;
