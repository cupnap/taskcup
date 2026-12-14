CREATE SEQUENCE mail_delivery_dispatch_turn;
CREATE TABLE mail_delivery_queue_owners (
  queue_owner text PRIMARY KEY,
  last_dispatch bigint NOT NULL DEFAULT nextval('mail_delivery_dispatch_turn')
);
CREATE INDEX mail_delivery_queue_owners_turn ON mail_delivery_queue_owners (last_dispatch);

ALTER TABLE mail_delivery ADD COLUMN queue_owner text;

CREATE FUNCTION register_mail_delivery_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  project_key text;
  project uuid;
BEGIN
  IF NOT NEW.digest THEN
    project_key := NEW.items #>> '{0,projectId}';
    IF pg_input_is_valid(project_key,'uuid') THEN
      project := project_key::uuid;
    ELSIF NEW.issue_id IS NOT NULL THEN
      SELECT project_id INTO project FROM issues WHERE id=NEW.issue_id;
    END IF;
  END IF;
  NEW.queue_owner := CASE WHEN project IS NOT NULL THEN 'project:'||project ELSE 'user:'||NEW.user_id END;
  INSERT INTO mail_delivery_queue_owners(queue_owner)
    SELECT NEW.queue_owner
    WHERE NOT EXISTS (SELECT FROM mail_delivery_queue_owners o WHERE o.queue_owner=NEW.queue_owner)
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER register_mail_delivery_owner
  BEFORE INSERT OR UPDATE OF state,queue_owner ON mail_delivery
  FOR EACH ROW
  WHEN (NEW.queue_owner IS NULL AND NEW.state IN ('queued','retry','preparing','sending'))
  EXECUTE FUNCTION register_mail_delivery_owner();
