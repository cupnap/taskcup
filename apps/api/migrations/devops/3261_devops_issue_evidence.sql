CREATE TABLE devops_issue_evidence (
  metric text NOT NULL,
  project_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  total bigint NOT NULL,
  PRIMARY KEY(metric, project_id, issue_id)
);
CREATE INDEX devops_issue_evidence_empty ON devops_issue_evidence(metric, project_id, issue_id) WHERE total=0;
ALTER TABLE devops_records ADD COLUMN evidence_projected boolean NOT NULL DEFAULT false;
ALTER TABLE devops_records ALTER COLUMN evidence_projected SET DEFAULT true;

CREATE FUNCTION devops_evidence_metrics(kind text, status text, environment_type text, item jsonb)
RETURNS text[] LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT array_remove(ARRAY[
    kind,
    CASE WHEN status<>'' THEN kind||':'||status END,
    CASE WHEN kind='deployment' AND environment_type<>'' THEN 'deployment_type:'||environment_type END,
    CASE WHEN kind='deployment' THEN 'deployment_name:'||lower(item->'environment'->>'name') END,
    CASE WHEN kind='deployment' AND environment_type='production' AND status='successful' THEN 'production_success' END
  ], NULL)
$$;

CREATE FUNCTION devops_evidence_delta_sql(source text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT 'INSERT INTO devops_issue_evidence AS e(metric, project_id, issue_id, total)
    SELECT metric, d.project_id, d.issue_id, sum(d.delta)
    FROM ('||source||') d
    CROSS JOIN LATERAL unnest(devops_evidence_metrics(d.kind, coalesce(d.status, ''''),
      coalesce(d.environment_type, ''''), d.item)) metrics(metric)
    GROUP BY metric, d.project_id, d.issue_id HAVING sum(d.delta)<>0
    ORDER BY metric, d.project_id, d.issue_id
    ON CONFLICT(metric, project_id, issue_id) DO UPDATE SET total=e.total+excluded.total'
$$;

CREATE FUNCTION devops_refresh_link_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Transition tables group an entire import or cleanup batch before touching counters.
  -- Serialize with the online backfill until each affected record has been projected.
  PERFORM d.id FROM devops_records d WHERE NOT d.evidence_projected
    AND d.id IN (SELECT record_id FROM changed_links) ORDER BY d.id FOR NO KEY UPDATE;
  EXECUTE devops_evidence_delta_sql(
    'SELECT d.*, l.issue_id, '||CASE WHEN TG_OP='INSERT' THEN '1' ELSE '-1' END||' AS delta
     FROM changed_links l JOIN devops_records d ON d.id=l.record_id WHERE d.evidence_projected');
  RETURN NULL;
END
$$;

CREATE FUNCTION devops_refresh_record_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE devops_evidence_delta_sql(
    'WITH changed AS MATERIALIZED (
       SELECT n.id FROM before_records o JOIN after_records n USING(id)
       WHERE o.evidence_projected IS DISTINCT FROM n.evidence_projected OR o.project_id IS DISTINCT FROM n.project_id
         OR devops_evidence_metrics(o.kind,coalesce(o.status,''''),coalesce(o.environment_type,''''),o.item)
         IS DISTINCT FROM devops_evidence_metrics(n.kind,coalesce(n.status,''''),coalesce(n.environment_type,''''),n.item)
     )
     SELECT o.*, l.issue_id, -1 AS delta FROM changed c
       JOIN before_records o USING(id) JOIN devops_issue_links l ON l.record_id=c.id WHERE o.evidence_projected
     UNION ALL
     SELECT n.*, l.issue_id, 1 AS delta FROM changed c
       JOIN after_records n USING(id) JOIN devops_issue_links l ON l.record_id=c.id WHERE n.evidence_projected');
  RETURN NULL;
END
$$;

CREATE FUNCTION devops_unlink_before_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Link deletion needs the old classification even when the record itself is expiring.
  DELETE FROM devops_issue_links WHERE record_id=OLD.id;
  RETURN OLD;
END
$$;

CREATE TRIGGER devops_link_evidence_insert AFTER INSERT ON devops_issue_links
  REFERENCING NEW TABLE AS changed_links FOR EACH STATEMENT EXECUTE FUNCTION devops_refresh_link_evidence();
CREATE TRIGGER devops_link_evidence_delete AFTER DELETE ON devops_issue_links
  REFERENCING OLD TABLE AS changed_links FOR EACH STATEMENT EXECUTE FUNCTION devops_refresh_link_evidence();
CREATE TRIGGER devops_record_evidence_update AFTER UPDATE ON devops_records
  REFERENCING OLD TABLE AS before_records NEW TABLE AS after_records
  FOR EACH STATEMENT EXECUTE FUNCTION devops_refresh_record_evidence();
CREATE TRIGGER devops_record_evidence_delete BEFORE DELETE ON devops_records
  FOR EACH ROW EXECUTE FUNCTION devops_unlink_before_delete();
