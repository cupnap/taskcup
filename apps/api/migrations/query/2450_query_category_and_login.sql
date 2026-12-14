ALTER TABLE issues
  ADD COLUMN status_category_changed_at timestamptz,
  ADD COLUMN query_status_entered_at timestamptz,
  ADD COLUMN query_status_dates_copied boolean NOT NULL DEFAULT false;
ALTER TABLE issues ALTER COLUMN query_status_dates_copied SET DEFAULT true;
ALTER TABLE issue_statuses ADD COLUMN query_category_changed_at timestamptz;

INSERT INTO core_backfills(name,completed_at)
SELECT 'query.status_category_dates',CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END;

-- Capture the original category on the first change during the backfill.
-- NULL records a status created after the migration, with no legacy category.
CREATE TABLE query_preserved_status_categories (id uuid PRIMARY KEY, category text);
CREATE FUNCTION query_preserve_status_category() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.category=NEW.category THEN RETURN NULL; END IF;
  IF EXISTS (SELECT FROM core_backfills WHERE name='query.status_category_dates' AND completed_at IS NULL) THEN
    IF TG_OP='INSERT' THEN
      INSERT INTO query_preserved_status_categories(id) VALUES(NEW.id) ON CONFLICT DO NOTHING;
    ELSE
      INSERT INTO query_preserved_status_categories VALUES(OLD.id,OLD.category) ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER query_preserve_status_category AFTER INSERT OR UPDATE OF category OR DELETE ON issue_statuses
  FOR EACH ROW EXECUTE FUNCTION query_preserve_status_category();

CREATE FUNCTION query_legacy_status_dates(issue_ids uuid[])
RETURNS TABLE(issue_id uuid, entered_at timestamptz, category_changed_at timestamptz)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  -- Resolve categories once. Legacy history can contain arbitrary JSON, so
  -- look up its scalar text without ever casting it to a UUID.
  WITH categories AS MATERIALIZED (
    SELECT jsonb_object_agg(coalesce(s.id,p.id)::text,
      CASE WHEN p.id IS NULL THEN s.category ELSE p.category END) AS by_id
    FROM issue_statuses s FULL JOIN query_preserved_status_categories p USING(id)
  )
  SELECT h.issue_id,max(h.created_at) AS entered_at,
    max(h.created_at) FILTER (WHERE
      ((SELECT by_id FROM categories) ->> (h.old_value #>> '{}')) <>
      ((SELECT by_id FROM categories) ->> (h.new_value #>> '{}'))
    ) AS category_changed_at
  FROM issue_history h
  WHERE h.field='statusId' AND h.old_value<>h.new_value AND h.issue_id=ANY(issue_ids)
  GROUP BY h.issue_id
$$;

CREATE FUNCTION query_effective_category_date(
  created_at timestamptz, entered_at timestamptz, issue_change timestamptz, status_change timestamptz
) RETURNS timestamptz LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT greatest(created_at,issue_change,
    CASE WHEN status_change>=coalesce(entered_at,created_at) THEN status_change END)
$$;

CREATE FUNCTION query_track_status_move() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous issue_statuses%ROWTYPE;
  destination text;
  entered_at timestamptz := OLD.query_status_entered_at;
  category_changed_at timestamptz := OLD.status_category_changed_at;
BEGIN
  SELECT * INTO previous FROM issue_statuses WHERE id=OLD.status_id;
  SELECT category INTO destination FROM issue_statuses WHERE id=NEW.status_id;
  IF NOT OLD.query_status_dates_copied AND previous.category IS NOT DISTINCT FROM destination THEN
    SELECT dates.entered_at,dates.category_changed_at INTO entered_at,category_changed_at
    FROM query_legacy_status_dates(ARRAY[OLD.id]) dates;
  END IF;
  NEW.query_status_entered_at := statement_timestamp();
  NEW.query_status_dates_copied := true;
  NEW.status_category_changed_at := CASE WHEN previous.category IS DISTINCT FROM destination
    THEN NEW.query_status_entered_at
    ELSE query_effective_category_date(OLD.created_at,entered_at,category_changed_at,previous.query_category_changed_at) END;
  RETURN NEW;
END;
$$;
CREATE TRIGGER query_track_status_move BEFORE UPDATE OF status_id ON issues
  FOR EACH ROW WHEN (OLD.status_id IS DISTINCT FROM NEW.status_id)
  EXECUTE FUNCTION query_track_status_move();

CREATE FUNCTION query_track_status_recategorization() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.query_category_changed_at := statement_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER query_track_status_recategorization BEFORE UPDATE OF category ON issue_statuses
  FOR EACH ROW WHEN (OLD.category IS DISTINCT FROM NEW.category)
  EXECUTE FUNCTION query_track_status_recategorization();

ALTER TABLE sessions ADD COLUMN previous_login_at timestamptz, ADD COLUMN query_legacy_login_copied boolean;
ALTER TABLE sessions ALTER COLUMN query_legacy_login_copied SET DEFAULT false;

INSERT INTO core_backfills(name,completed_at)
SELECT name,CASE WHEN EXISTS (SELECT FROM sessions) THEN NULL ELSE now() END
FROM (VALUES ('query.previous_login'),('query.previous_login_cleanup')) jobs(name);

-- Keep the preceding login of a legacy session stable while expiring or revoking
-- its neighbours. The worker purges these timestamps after storing the results.
CREATE TABLE query_preserved_login_times (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at timestamptz NOT NULL
);
CREATE INDEX query_preserved_login_user_time ON query_preserved_login_times(user_id,created_at DESC,id DESC);

CREATE FUNCTION query_preserve_login_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.query_legacy_login_copied IS DISTINCT FROM false
    AND (TG_OP='DELETE' OR NEW.created_at IS DISTINCT FROM OLD.created_at)
    AND EXISTS (SELECT FROM core_backfills WHERE name='query.previous_login' AND completed_at IS NULL)
    AND EXISTS (SELECT FROM users WHERE id=OLD.user_id) THEN
    -- The cleanup waits for writers that observed the incomplete backfill.
    PERFORM pg_advisory_xact_lock_shared(2450,1);
    IF EXISTS (SELECT FROM core_backfills WHERE name='query.previous_login' AND completed_at IS NULL) THEN
      INSERT INTO query_preserved_login_times VALUES(OLD.id,OLD.user_id,OLD.created_at) ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER query_preserve_login_time AFTER UPDATE OF created_at OR DELETE ON sessions
  FOR EACH ROW EXECUTE FUNCTION query_preserve_login_time();

CREATE FUNCTION query_previous_legacy_login(person uuid, session uuid, login_time timestamptz)
RETURNS timestamptz LANGUAGE sql STABLE PARALLEL SAFE AS $$
  WITH anchor AS (
    SELECT coalesce((SELECT created_at FROM query_preserved_login_times WHERE id=session),login_time) AS created_at
  )
  SELECT greatest(
    (SELECT s.created_at FROM sessions s WHERE s.user_id=person
      AND (s.created_at,s.id)<(anchor.created_at,session)
      AND s.query_legacy_login_copied IS DISTINCT FROM false
      AND NOT EXISTS (SELECT FROM query_preserved_login_times saved WHERE saved.id=s.id)
      ORDER BY s.created_at DESC,s.id DESC LIMIT 1),
    (SELECT saved.created_at FROM query_preserved_login_times saved WHERE saved.user_id=person
      AND (saved.created_at,saved.id)<(anchor.created_at,session)
      ORDER BY saved.created_at DESC,saved.id DESC LIMIT 1)
  ) FROM anchor
$$;

CREATE FUNCTION query_capture_previous_login() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.previous_login_at := (SELECT last_login_at FROM users WHERE id=NEW.user_id AND last_login_at<NEW.created_at);
  RETURN NEW;
END;
$$;
CREATE TRIGGER query_capture_previous_login BEFORE INSERT ON sessions
  FOR EACH ROW EXECUTE FUNCTION query_capture_previous_login();
