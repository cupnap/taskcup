-- The previous server image uses these turns after a rollback.
-- Restore them on databases that already applied the earlier form of 3474.
DO $$
BEGIN
  IF to_regclass('mail_delivery_turns') IS NULL THEN
    INSERT INTO core_backfills(name,completed_at) VALUES ('mail.delivery_turns',NULL)
    ON CONFLICT (name) DO UPDATE SET completed_at=NULL,last_id=NULL,schema_retry_at='-infinity';
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS mail_delivery_turns (
  lane text NOT NULL CHECK (lane IN ('security','transactional','bulk')),
  owner_id uuid NOT NULL,
  served_at timestamptz NOT NULL DEFAULT '-infinity',
  PRIMARY KEY (lane,owner_id)
);
CREATE INDEX IF NOT EXISTS mail_delivery_turns_order ON mail_delivery_turns(lane,served_at,owner_id);

-- A transaction may enqueue several owners in any order. Keep the changes
-- private until commit, then register the legacy turns in a single sorted pass.
CREATE TABLE mail_delivery_legacy_turn_updates (
  writer_xid xid8 NOT NULL,
  lane text,
  owner_id uuid,
  UNIQUE NULLS NOT DISTINCT (writer_xid,lane,owner_id),
  CHECK ((lane IS NULL) = (owner_id IS NULL))
);

CREATE FUNCTION flush_mail_delivery_legacy_turns() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  turn record;
BEGIN
  WITH pending AS (
    DELETE FROM mail_delivery_legacy_turn_updates WHERE writer_xid=NEW.writer_xid RETURNING lane,owner_id
  )
  INSERT INTO mail_delivery_turns(lane,owner_id)
  SELECT p.lane,p.owner_id FROM pending p
  WHERE p.owner_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM mail_delivery_turns t WHERE t.lane=p.lane AND t.owner_id=p.owner_id
  )
  ORDER BY p.lane,p.owner_id
  ON CONFLICT DO NOTHING;
  RETURN NULL;
EXCEPTION WHEN serialization_failure THEN
  -- At repeatable read, a committed turn newer than this snapshot can reject
  -- the batch. Keep registering the other owners in the same lock order.
  FOR turn IN
    SELECT lane,owner_id FROM mail_delivery_legacy_turn_updates
    WHERE writer_xid=NEW.writer_xid AND owner_id IS NOT NULL ORDER BY lane,owner_id
  LOOP
    BEGIN
      INSERT INTO mail_delivery_turns(lane,owner_id) VALUES (turn.lane,turn.owner_id) ON CONFLICT DO NOTHING;
    EXCEPTION WHEN serialization_failure THEN
      NULL; -- Another transaction has already registered this turn.
    END;
  END LOOP;
  DELETE FROM mail_delivery_legacy_turn_updates WHERE writer_xid=NEW.writer_xid;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER flush_mail_delivery_legacy_turns
  AFTER INSERT ON mail_delivery_legacy_turn_updates DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.owner_id IS NULL) EXECUTE FUNCTION flush_mail_delivery_legacy_turns();

CREATE OR REPLACE FUNCTION register_mail_delivery_turn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  delivery_lane text;
  delivery_owner uuid;
BEGIN
  IF NEW.state IN ('queued','retry','preparing','sending') THEN
    delivery_lane := mail_delivery_lane(NEW.notice_owner_id,NEW.digest,NEW.bulk_project_id,NEW.security_kind,NEW.verify_address);
    delivery_owner := coalesce(NEW.notice_owner_id,NEW.bulk_project_id,NEW.user_id);
    IF NOT EXISTS (SELECT FROM mail_delivery_turns WHERE lane=delivery_lane AND owner_id=delivery_owner) THEN
      INSERT INTO mail_delivery_legacy_turn_updates VALUES (pg_current_xact_id(),delivery_lane,delivery_owner)
      ON CONFLICT DO NOTHING;
      INSERT INTO mail_delivery_legacy_turn_updates(writer_xid) VALUES (pg_current_xact_id()) ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER register_mail_delivery_turn AFTER INSERT ON mail_delivery
  FOR EACH ROW EXECUTE FUNCTION register_mail_delivery_turn();
CREATE OR REPLACE TRIGGER register_mail_delivery_retry_turn AFTER UPDATE OF state ON mail_delivery
  FOR EACH ROW WHEN (OLD.state NOT IN ('queued','retry','preparing','sending') AND NEW.state='retry')
  EXECUTE FUNCTION register_mail_delivery_turn();
