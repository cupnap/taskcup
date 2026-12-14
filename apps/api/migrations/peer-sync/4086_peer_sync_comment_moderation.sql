ALTER TABLE peer_sync_items ADD COLUMN moderation_receipt text;
ALTER TABLE issue_comments ADD COLUMN redacted_body_version integer,
  ADD COLUMN redaction_withheld boolean NOT NULL DEFAULT false;

CREATE TABLE peer_sync_withdrawn_comment_versions (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  proof text NOT NULL,
  PRIMARY KEY(issue_id,proof)
);

ALTER TABLE query_comment_activity ADD COLUMN moderated_public_withdrawal boolean NOT NULL DEFAULT false;
