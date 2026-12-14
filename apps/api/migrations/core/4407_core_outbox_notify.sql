CREATE FUNCTION notify_outbox_events() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify(TG_ARGV[0], '');
  RETURN NULL;
END
$$;

CREATE TRIGGER outbox_events_notify
AFTER INSERT ON outbox_events
FOR EACH STATEMENT
EXECUTE FUNCTION notify_outbox_events('taskcup_outbox_events');

CREATE TRIGGER outbox_replay_notify
AFTER INSERT OR UPDATE OF retry_at ON outbox_dead_letters
FOR EACH STATEMENT
EXECUTE FUNCTION notify_outbox_events('taskcup_outbox_replay');
