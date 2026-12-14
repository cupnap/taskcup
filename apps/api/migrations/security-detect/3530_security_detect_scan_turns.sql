-- A project's turn comes when its earliest queued scan is due, after the projects that were due
-- before it. Projects whose scans all wait for a retry stay out of the dispatch walk until then.
ALTER TABLE security_detect_scan_owners
  ADD COLUMN last_turn_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ADD COLUMN next_turn_at timestamptz;

CREATE FUNCTION security_detect_scan_turn(project uuid,last timestamptz) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT greatest(last,due) FROM (
    SELECT min(s.ready_at) AS due FROM security_detect_attachment_scans s WHERE s.project_id=project AND s.status='queued'
  ) head WHERE due IS NOT NULL
$$;

CREATE FUNCTION security_detect_scan_owner_turn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.next_turn_at := security_detect_scan_turn(NEW.project_id,NEW.last_turn_at);
  RETURN NEW;
END $$;
CREATE TRIGGER security_detect_scan_owner_turn BEFORE INSERT OR UPDATE OF last_turn_at ON security_detect_scan_owners
  FOR EACH ROW EXECUTE FUNCTION security_detect_scan_owner_turn();

-- Every statement that queues, delays, claims or finishes scans moves the turns of their projects once.
CREATE FUNCTION security_detect_scan_turns() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    UPDATE security_detect_scan_owners o SET next_turn_at=t.turn
    FROM (SELECT p.project_id,security_detect_scan_turn(p.project_id,w.last_turn_at) AS turn
      FROM (SELECT DISTINCT project_id FROM added WHERE status='queued') p JOIN security_detect_scan_owners w USING (project_id)) t
    WHERE o.project_id=t.project_id AND o.next_turn_at IS DISTINCT FROM t.turn;
  ELSIF TG_OP='UPDATE' THEN
    UPDATE security_detect_scan_owners o SET next_turn_at=t.turn
    FROM (SELECT p.project_id,security_detect_scan_turn(p.project_id,w.last_turn_at) AS turn
      FROM (SELECT project_id FROM added WHERE status='queued' UNION SELECT project_id FROM removed WHERE status='queued') p
      JOIN security_detect_scan_owners w USING (project_id)) t
    WHERE o.project_id=t.project_id AND o.next_turn_at IS DISTINCT FROM t.turn;
  ELSE
    UPDATE security_detect_scan_owners o SET next_turn_at=t.turn
    FROM (SELECT p.project_id,security_detect_scan_turn(p.project_id,w.last_turn_at) AS turn
      FROM (SELECT DISTINCT project_id FROM removed WHERE status='queued') p JOIN security_detect_scan_owners w USING (project_id)) t
    WHERE o.project_id=t.project_id AND o.next_turn_at IS DISTINCT FROM t.turn;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER security_detect_scan_turns_insert AFTER INSERT ON security_detect_attachment_scans
  REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION security_detect_scan_turns();
CREATE TRIGGER security_detect_scan_turns_update AFTER UPDATE ON security_detect_attachment_scans
  REFERENCING OLD TABLE AS removed NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION security_detect_scan_turns();
CREATE TRIGGER security_detect_scan_turns_delete AFTER DELETE ON security_detect_attachment_scans
  REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION security_detect_scan_turns();

UPDATE security_detect_scan_owners o SET next_turn_at=security_detect_scan_turn(o.project_id,o.last_turn_at);
