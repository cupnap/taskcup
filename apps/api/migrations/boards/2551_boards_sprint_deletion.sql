ALTER TABLE board_sprints ADD COLUMN deleted_at timestamptz;

CREATE TABLE board_sprint_deletions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  board_id uuid NOT NULL,
  sprint_id uuid NOT NULL UNIQUE,
  actor_id uuid NOT NULL REFERENCES users,
  moves jsonb NOT NULL,
  event jsonb NOT NULL,
  step integer NOT NULL DEFAULT 0,
  cursor uuid,
  processed integer NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX board_sprint_deletions_ready ON board_sprint_deletions(ready_at,created_at,id)
  WHERE state IN ('queued','running');
-- The following concurrent migration commits this short constraint switch
-- before PostgreSQL scans issues to build or validate anything.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='issues'::regclass
      AND conname='issues_project_id_board_sprint_id_fkey') THEN
    ALTER TABLE issues
      DROP CONSTRAINT issues_project_id_board_sprint_id_fkey,
      ADD CONSTRAINT issues_board_sprint_id_fkey
        FOREIGN KEY (board_sprint_id) REFERENCES board_sprints ON DELETE SET NULL NOT VALID;
  END IF;
END;
$$;
