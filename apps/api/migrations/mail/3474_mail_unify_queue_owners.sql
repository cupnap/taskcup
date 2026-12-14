-- Subscription runs are owned by the subscriber, even for recipients in a group.
-- Issue deliveries are owned by the project; other deliveries belong to the user.
CREATE OR REPLACE FUNCTION register_mail_delivery_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  project_key text;
  project uuid;
BEGIN
  IF NEW.notice_owner_id IS NOT NULL THEN
    NEW.queue_owner := 'user:'||NEW.notice_owner_id;
  ELSE
    IF NOT NEW.digest THEN
      project_key := NEW.items #>> '{0,projectId}';
      IF pg_input_is_valid(project_key,'uuid') THEN
        project := project_key::uuid;
      ELSIF NEW.issue_id IS NOT NULL THEN
        SELECT project_id INTO project FROM issues WHERE id=NEW.issue_id;
      END IF;
    END IF;
    NEW.queue_owner := CASE WHEN project IS NOT NULL THEN 'project:'||project ELSE 'user:'||NEW.user_id END;
  END IF;
  INSERT INTO mail_delivery_queue_owners(queue_owner)
    SELECT NEW.queue_owner
    WHERE NOT EXISTS (SELECT FROM mail_delivery_queue_owners o WHERE o.queue_owner=NEW.queue_owner)
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER register_mail_delivery_owner
  BEFORE INSERT OR UPDATE OF state,queue_owner,notice_owner_id ON mail_delivery
  FOR EACH ROW
  WHEN (NEW.state IN ('queued','retry','preparing','sending') AND (
    NEW.queue_owner IS NULL OR (NEW.notice_owner_id IS NOT NULL AND NEW.queue_owner IS DISTINCT FROM 'user:'||NEW.notice_owner_id)))
  EXECUTE FUNCTION register_mail_delivery_owner();

DROP INDEX mail_delivery_queue_owners_turn;
