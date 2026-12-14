-- Legacy values with NULL documents are Markdown. Track literal values separately
-- so changing the renderer back to rich can present the original text as paragraphs.
ALTER TABLE issues ADD COLUMN description_plain boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT issues_plain_description_has_no_document CHECK (NOT description_plain OR description_doc IS NULL) NOT VALID;
ALTER TABLE issue_comments ADD COLUMN body_plain boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT issue_comments_plain_body_has_no_document CHECK (NOT body_plain OR body_doc IS NULL) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.issues.plain_description','issues','issues_plain_description_has_no_document'),
  ('schema.issue_comments.plain_body','issue_comments','issue_comments_plain_body_has_no_document')
ON CONFLICT(name) DO UPDATE SET completed_at=NULL,updated_at=now();
