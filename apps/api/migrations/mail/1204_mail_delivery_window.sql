ALTER TABLE mail_preferences ADD COLUMN timing text NOT NULL DEFAULT 'grouped' CHECK (timing IN ('grouped','immediate'));

DROP INDEX mail_delivery_pending_issue_group;
CREATE INDEX mail_delivery_pending_issue_group ON mail_delivery(user_id,issue_id,first_event_at DESC)
  WHERE state='queued' AND NOT digest AND group_key IS NOT NULL;

CREATE SEQUENCE mail_digest_source_id AS bigint;
ALTER TABLE mail_source_events
  ADD COLUMN digest_id bigint UNIQUE,
  ADD COLUMN digest_items jsonb;
CREATE TABLE mail_digest_items (
  delivery_id uuid NOT NULL REFERENCES mail_delivery ON DELETE CASCADE,
  source_id bigint NOT NULL REFERENCES mail_source_events(digest_id),
  kinds text[] NOT NULL,
  PRIMARY KEY (delivery_id,source_id)
);
CREATE INDEX mail_digest_items_source ON mail_digest_items(source_id);

ALTER TABLE issue_history ADD COLUMN writer_xid xid8;
ALTER TABLE issue_history ALTER COLUMN writer_xid SET DEFAULT pg_current_xact_id();
CREATE INDEX mail_issue_history_source ON issue_history(issue_id,writer_xid) WHERE writer_xid IS NOT NULL;
