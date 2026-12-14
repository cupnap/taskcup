-- taskcup:online
ALTER TABLE issue_comments
  ADD COLUMN editor_id uuid,
  ADD COLUMN properties jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD CONSTRAINT issue_comments_editor_id_fkey FOREIGN KEY (editor_id) REFERENCES users ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT issue_comments_properties_check CHECK (jsonb_typeof(properties)='object') NOT VALID;
