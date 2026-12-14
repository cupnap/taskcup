ALTER TABLE project_goals ADD COLUMN score numeric(2,1) CHECK (score BETWEEN 0 AND 1);
ALTER TABLE goal_status_updates ADD COLUMN score numeric(2,1) CHECK (score BETWEEN 0 AND 1);
ALTER TABLE goal_followers ADD COLUMN following boolean NOT NULL DEFAULT true;
ALTER TABLE goal_project_followers ADD COLUMN following boolean NOT NULL DEFAULT true;

CREATE FUNCTION follow_goal_on_ownership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO goal_followers(goal_id,user_id) VALUES (NEW.id,NEW.owner_id) ON CONFLICT DO NOTHING;
  RETURN NEW;
END
$$;
CREATE TRIGGER goal_owner_follows AFTER INSERT OR UPDATE OF owner_id ON project_goals
  FOR EACH ROW EXECUTE FUNCTION follow_goal_on_ownership();

CREATE FUNCTION follow_status_updates_on_leadership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.lead_id IS NOT NULL THEN
    INSERT INTO goal_project_followers(project_id,user_id) VALUES (NEW.id,NEW.lead_id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER project_lead_follows AFTER INSERT OR UPDATE OF lead_id ON projects
  FOR EACH ROW EXECUTE FUNCTION follow_status_updates_on_leadership();

INSERT INTO goal_followers(goal_id,user_id) SELECT id,owner_id FROM project_goals ON CONFLICT DO NOTHING;
INSERT INTO goal_project_followers(project_id,user_id)
  SELECT id,lead_id FROM projects WHERE lead_id IS NOT NULL ON CONFLICT DO NOTHING;
