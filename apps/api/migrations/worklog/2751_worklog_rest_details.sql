-- taskcup:online
ALTER TABLE worklog_entries
  ADD COLUMN comment_doc jsonb,
  ADD COLUMN editor_id uuid,
  ADD COLUMN properties jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD CONSTRAINT worklog_entries_editor_id_fkey FOREIGN KEY (editor_id) REFERENCES users ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT worklog_entries_properties_check CHECK (jsonb_typeof(properties)='object') NOT VALID;
