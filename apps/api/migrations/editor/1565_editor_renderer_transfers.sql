CREATE TABLE editor_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users,
  moves jsonb NOT NULL,
  event jsonb NOT NULL,
  step integer NOT NULL DEFAULT 0,
  cursor uuid,
  processed integer NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','completed','failed')),
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX editor_transfers_ready ON editor_transfers(ready_at,created_at,id) WHERE state IN ('queued','running');
CREATE INDEX editor_transfers_project ON editor_transfers(project_id) WHERE state<>'completed';

-- A valid rich comment can project to more than 20,000 characters (for
-- example table separators). Conversion must retain its complete text.
ALTER TABLE issue_comments DROP CONSTRAINT issue_comments_body_check,
  ADD CONSTRAINT issue_comments_body_check CHECK (
    length(btrim(body)) > 0 AND (body_doc IS NOT NULL OR body_plain OR length(body) <= 20000)
  ) NOT VALID;
