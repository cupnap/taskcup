-- Cached release counters use the same live issue state as list and report queries.
CREATE OR REPLACE FUNCTION refresh_release_progress_links()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deltas release_progress_delta[];
BEGIN
  SELECT array_agg(ROW(version_id,status_id,security_level_id,author_id,assignee_id,issue_count)::release_progress_delta)
  INTO deltas
  FROM (
    SELECT m.version_id,i.status_id,i.security_level_id,i.author_id,i.assignee_id,
      count(*) * TG_ARGV[0]::integer AS issue_count
    FROM changed_links m JOIN issues i ON i.id=m.issue_id
    JOIN release_versions v ON v.id=m.version_id
    WHERE m.field='fixVersions' AND i.deleted_at IS NULL AND i.archived_at IS NULL
    GROUP BY m.version_id,i.status_id,i.security_level_id,i.author_id,i.assignee_id
  ) tally;
  IF deltas IS NOT NULL THEN
    PERFORM apply_release_progress(deltas,release_progress_shard());
  END IF;
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION refresh_release_progress_issues()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deltas release_progress_delta[];
BEGIN
  WITH changed AS MATERIALIZED (
    SELECT b.id,b.status_id,b.security_level_id,b.author_id,b.assignee_id,coalesce(b.deleted_at,b.archived_at) AS deleted_at,
      a.status_id AS next_status,a.security_level_id AS next_level,a.author_id AS next_author,
      a.assignee_id AS next_assignee,coalesce(a.deleted_at,a.archived_at) AS next_deleted
    FROM before_issues b JOIN after_issues a USING(id)
    WHERE (b.status_id,b.author_id,b.assignee_id,b.security_level_id,b.deleted_at,b.archived_at)
      IS DISTINCT FROM (a.status_id,a.author_id,a.assignee_id,a.security_level_id,a.deleted_at,a.archived_at)
  ), sides AS (
    SELECT c.id,s.status_id,s.security_level_id,s.author_id,s.assignee_id,s.delta
    FROM changed c CROSS JOIN LATERAL (VALUES
      (c.status_id,c.security_level_id,c.author_id,c.assignee_id,c.deleted_at,-1),
      (c.next_status,c.next_level,c.next_author,c.next_assignee,c.next_deleted,1)
    ) s(status_id,security_level_id,author_id,assignee_id,deleted_at,delta)
    WHERE s.deleted_at IS NULL
  )
  SELECT array_agg(ROW(version_id,status_id,security_level_id,author_id,assignee_id,issue_count)::release_progress_delta)
  INTO deltas
  FROM (
    SELECT m.version_id,s.status_id,s.security_level_id,s.author_id,s.assignee_id,sum(s.delta) AS issue_count
    FROM sides s JOIN release_issue_versions m ON m.issue_id=s.id AND m.field='fixVersions'
    GROUP BY m.version_id,s.status_id,s.security_level_id,s.author_id,s.assignee_id
  ) tally;
  IF deltas IS NOT NULL THEN
    PERFORM apply_release_progress(deltas,release_progress_shard());
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER release_progress_issue_removed ON issues;
CREATE TRIGGER release_progress_issue_removed
BEFORE DELETE ON issues FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND OLD.archived_at IS NULL)
EXECUTE FUNCTION remove_release_progress_issue();
