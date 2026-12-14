CREATE FUNCTION register_issue_transfer_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('INSERT INTO %s(actor_id,last_dispatch) VALUES($1,0) ON CONFLICT DO NOTHING',TG_ARGV[0]::regclass)
    USING (to_jsonb(NEW)->>TG_ARGV[1])::uuid;
  RETURN NEW;
END $$;

CREATE TRIGGER category_transfer_owner AFTER INSERT ON category_transfers
  FOR EACH ROW EXECUTE FUNCTION register_issue_transfer_owner('category_transfer_owners','project_id');
CREATE TRIGGER goal_schedule_owner AFTER INSERT ON goal_schedule_jobs
  FOR EACH ROW EXECUTE FUNCTION register_issue_transfer_owner('goal_schedule_owners','project_id');
CREATE TRIGGER approval_reconciliation_owner AFTER INSERT ON workflow_approval_reconciliations
  FOR EACH ROW EXECUTE FUNCTION register_issue_transfer_owner('workflow_approval_owners','id');
CREATE TRIGGER approval_publication_owner AFTER INSERT ON workflow_approval_publications
  FOR EACH ROW EXECUTE FUNCTION register_issue_transfer_owner('workflow_approval_publication_owners','id');
CREATE TRIGGER approval_roster_fill_owner AFTER INSERT ON workflow_approval_roster_fills
  FOR EACH ROW EXECUTE FUNCTION register_issue_transfer_owner('workflow_approval_publication_owners','project_id');

INSERT INTO category_transfer_owners (actor_id,last_dispatch)
  SELECT DISTINCT project_id,0 FROM category_transfers ON CONFLICT DO NOTHING;
INSERT INTO goal_schedule_owners (actor_id,last_dispatch)
  SELECT DISTINCT project_id,0 FROM goal_schedule_jobs ON CONFLICT DO NOTHING;
INSERT INTO workflow_approval_owners (actor_id,last_dispatch)
  SELECT id,0 FROM workflow_approval_reconciliations ON CONFLICT DO NOTHING;
INSERT INTO workflow_approval_publication_owners (actor_id,last_dispatch)
  SELECT id,0 FROM workflow_approval_publications UNION SELECT project_id,0 FROM workflow_approval_roster_fills ON CONFLICT DO NOTHING;
