CREATE TABLE query_filter_subscription_turns (
  lane text NOT NULL CHECK (lane IN ('schedule','fanout')),
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  served_at timestamptz NOT NULL DEFAULT '-infinity',
  PRIMARY KEY (lane,owner_id)
);
CREATE INDEX query_subscription_turn_order ON query_filter_subscription_turns(lane,served_at,owner_id);

CREATE TABLE query_filter_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  filter_id uuid NOT NULL REFERENCES query_saved_filters ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  group_id uuid REFERENCES permission_groups ON DELETE CASCADE,
  schedule jsonb NOT NULL,
  only_when_results boolean NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  next_run_at timestamptz,
  last_run_at timestamptz
);
CREATE INDEX query_subscriptions_filter_owner ON query_filter_subscriptions(filter_id,owner_id,id);
CREATE INDEX query_subscriptions_owner ON query_filter_subscriptions(owner_id,id);
CREATE INDEX query_subscriptions_owner_due ON query_filter_subscriptions(owner_id,next_run_at,id) WHERE next_run_at IS NOT NULL;
CREATE INDEX query_subscriptions_due ON query_filter_subscriptions(next_run_at) WHERE next_run_at IS NOT NULL;
CREATE INDEX query_subscriptions_group ON query_filter_subscriptions(group_id) WHERE group_id IS NOT NULL;

CREATE TABLE query_filter_subscription_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES query_filter_subscriptions ON DELETE CASCADE,
  version integer NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  delivered_through uuid,
  fanout_complete boolean NOT NULL DEFAULT false
);
CREATE INDEX query_subscription_runs_subscription ON query_filter_subscription_runs(subscription_id,requested_at,id);
CREATE UNIQUE INDEX query_subscription_run_fanout_once
  ON query_filter_subscription_runs(subscription_id) WHERE NOT fanout_complete;
CREATE INDEX query_subscription_runs_retention ON query_filter_subscription_runs(requested_at,id) WHERE fanout_complete;

ALTER TABLE mail_delivery ADD COLUMN notice_owner_id uuid;

INSERT INTO core_backfills(name,completed_at)
SELECT 'query.filter_subscriptions',CASE WHEN EXISTS (SELECT FROM query_filter_preferences) THEN NULL ELSE now() END;

-- An old replica can still update the personal preference during an upgrade
-- or rollback. The new API updates the subscription first and mirrors this flag.
CREATE FUNCTION query_sync_legacy_filter_subscription() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE zone text;
BEGIN
  IF TG_OP='UPDATE' AND NEW.subscribed=OLD.subscribed THEN
    RETURN NEW;
  END IF;
  IF NEW.subscribed THEN
    IF EXISTS (SELECT FROM query_filter_subscriptions
      WHERE filter_id=NEW.filter_id AND owner_id=NEW.user_id AND group_id IS NULL) THEN
      RETURN NEW;
    END IF;
    SELECT time_zone INTO zone FROM users
      WHERE id=NEW.user_id AND NOT service_account AND NOT anonymous_author;
    IF NOT FOUND THEN
      RETURN NEW;
    END IF;
    IF zone IS NULL AND to_regprocedure('admin_site_setting_text(text)') IS NOT NULL THEN
      zone := admin_site_setting_text('timeZone');
    END IF;
    zone := coalesce(zone,'UTC');
    INSERT INTO query_filter_subscriptions(filter_id,owner_id,schedule,only_when_results,next_run_at)
    VALUES (NEW.filter_id,NEW.user_id,jsonb_build_object('kind','daily','time','08:00','timeZone',zone),true,
      (((statement_timestamp() AT TIME ZONE zone - interval '8 hours')::date + 1)+time '08:00') AT TIME ZONE zone);
    INSERT INTO query_filter_subscription_turns(lane,owner_id)
    VALUES ('schedule',NEW.user_id),('fanout',NEW.user_id) ON CONFLICT DO NOTHING;
  ELSIF TG_OP='UPDATE' THEN
    DELETE FROM query_filter_subscriptions
      WHERE filter_id=NEW.filter_id AND owner_id=NEW.user_id AND group_id IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER query_legacy_filter_subscription
AFTER INSERT OR UPDATE OF subscribed ON query_filter_preferences
FOR EACH ROW EXECUTE FUNCTION query_sync_legacy_filter_subscription();
