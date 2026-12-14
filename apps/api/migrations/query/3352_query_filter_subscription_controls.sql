ALTER TABLE query_filter_subscriptions ADD COLUMN pause_reason text
  CHECK (pause_reason IN ('filter-access','recipient-access','invalid-schedule'));

CREATE TABLE query_filter_subscription_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  min_interval_minutes integer NOT NULL DEFAULT 15 CHECK (min_interval_minutes BETWEEN 1 AND 1440),
  max_per_owner integer NOT NULL DEFAULT 20 CHECK (max_per_owner BETWEEN 1 AND 10000)
);
INSERT INTO query_filter_subscription_settings DEFAULT VALUES;

CREATE TABLE query_filter_subscription_opt_outs (
  subscription_id uuid NOT NULL REFERENCES query_filter_subscriptions ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY (subscription_id,user_id)
);
CREATE INDEX query_filter_subscription_opt_out_user ON query_filter_subscription_opt_outs(user_id,subscription_id);

CREATE TABLE mail_delivery_turns (
  lane text NOT NULL CHECK (lane IN ('transactional','bulk')),
  owner_id uuid NOT NULL,
  served_at timestamptz NOT NULL DEFAULT '-infinity',
  PRIMARY KEY (lane,owner_id)
);
CREATE INDEX mail_delivery_turns_order ON mail_delivery_turns(lane,served_at,owner_id);

CREATE FUNCTION mail_delivery_lane(owner_id uuid, digest boolean) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE RETURN
  CASE WHEN owner_id IS NOT NULL OR digest THEN 'bulk' ELSE 'transactional' END;

CREATE FUNCTION register_mail_delivery_turn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO mail_delivery_turns(lane,owner_id)
  VALUES (mail_delivery_lane(NEW.notice_owner_id,NEW.digest),coalesce(NEW.notice_owner_id,NEW.user_id))
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
CREATE TRIGGER register_mail_delivery_turn AFTER INSERT ON mail_delivery
  FOR EACH ROW EXECUTE FUNCTION register_mail_delivery_turn();
CREATE TRIGGER register_mail_delivery_retry_turn AFTER UPDATE OF state ON mail_delivery
  FOR EACH ROW WHEN (OLD.state NOT IN ('queued','retry','preparing','sending') AND NEW.state='retry')
  EXECUTE FUNCTION register_mail_delivery_turn();
