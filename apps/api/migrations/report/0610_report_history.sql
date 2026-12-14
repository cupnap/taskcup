CREATE INDEX issue_history_report_replay ON issue_history(issue_id,created_at,id)
  WHERE field IN ('statusId','storyPoints','resolvedAt');

CREATE TABLE report_status_categories (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  status_id uuid NOT NULL,
  at timestamptz NOT NULL,
  category text NOT NULL CHECK (category IN ('todo','in_progress','done')),
  PRIMARY KEY (project_id,status_id,at)
);

INSERT INTO report_status_categories(project_id,status_id,at,category)
  SELECT project_id,id,'-infinity',category FROM issue_statuses;

CREATE FUNCTION report_record_status_category() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.category=OLD.category THEN
    RETURN NEW;
  END IF;
  INSERT INTO report_status_categories(project_id,status_id,at,category)
    VALUES (NEW.project_id, NEW.id,
      CASE WHEN EXISTS (
        SELECT 1 FROM report_status_categories WHERE project_id=NEW.project_id AND status_id=NEW.id
      ) THEN clock_timestamp() ELSE '-infinity' END, NEW.category)
    ON CONFLICT (project_id,status_id,at) DO UPDATE SET category=excluded.category;
  RETURN NEW;
END;
$$;

CREATE TRIGGER report_record_status_category AFTER INSERT OR UPDATE OF category ON issue_statuses
  FOR EACH ROW EXECUTE FUNCTION report_record_status_category();

CREATE TABLE report_board_revisions (
  board_id uuid NOT NULL REFERENCES boards ON DELETE CASCADE,
  revision xid8 NOT NULL,
  at timestamptz NOT NULL,
  columns jsonb NOT NULL,
  PRIMARY KEY (board_id,revision)
);

CREATE FUNCTION report_board_columns(board uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id',c.id, 'name',c.name, 'statusIds',coalesce(m.ids,'{}'::uuid[])
  ) ORDER BY c.position),'[]'::jsonb)
  FROM board_columns c
  LEFT JOIN LATERAL (
    SELECT array_agg(status_id ORDER BY status_id) AS ids
    FROM board_column_statuses WHERE board_id=board AND column_id=c.id
  ) m ON true WHERE c.board_id=board;
$$;

INSERT INTO report_board_revisions(board_id,revision,at,columns)
  SELECT id,pg_current_xact_id(),'-infinity',report_board_columns(id) FROM boards;

CREATE FUNCTION report_record_board_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  board uuid := CASE WHEN TG_OP='DELETE' THEN OLD.board_id ELSE NEW.board_id END;
  transaction_id xid8 := pg_current_xact_id();
  latest report_board_revisions%ROWTYPE;
  snapshot jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM boards WHERE id=board) OR EXISTS (
    SELECT 1 FROM report_board_revisions WHERE board_id=board AND revision=transaction_id
  ) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO latest FROM report_board_revisions WHERE board_id=board ORDER BY revision DESC LIMIT 1;
  snapshot := report_board_columns(board);
  IF latest.columns IS DISTINCT FROM snapshot THEN
    INSERT INTO report_board_revisions(board_id,revision,at,columns)
      VALUES (board,transaction_id,CASE WHEN latest.revision IS NULL THEN '-infinity' ELSE clock_timestamp() END,snapshot);
  END IF;
  RETURN NULL;
END;
$$;

-- Board settings replace all mappings in one transaction. Read only the settled configuration.
CREATE CONSTRAINT TRIGGER report_columns_revision AFTER INSERT OR UPDATE OR DELETE ON board_columns
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION report_record_board_revision();
CREATE CONSTRAINT TRIGGER report_mapping_revision AFTER INSERT OR UPDATE OR DELETE ON board_column_statuses
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION report_record_board_revision();
