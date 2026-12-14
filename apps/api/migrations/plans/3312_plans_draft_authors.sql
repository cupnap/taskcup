ALTER TABLE plan_drafts ADD COLUMN author_id uuid REFERENCES users ON DELETE SET NULL;

ALTER TABLE plan_draft_creates
  ALTER COLUMN author_id DROP NOT NULL,
  DROP CONSTRAINT plan_draft_creates_author_id_fkey,
  ADD FOREIGN KEY (author_id) REFERENCES users ON DELETE SET NULL;
