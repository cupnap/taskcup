ALTER TABLE issue_attachments
  ADD COLUMN thumbnail_done boolean NOT NULL DEFAULT false,
  ADD COLUMN thumbnail_attempt_at timestamptz NOT NULL DEFAULT '-infinity';
