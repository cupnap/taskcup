ALTER TABLE mail_delivery
  ADD COLUMN actor_id uuid,
  ADD COLUMN first_event_at timestamptz,
  ADD COLUMN last_event_at timestamptz;

CREATE INDEX mail_delivery_pending_issue_group ON mail_delivery(user_id,issue_id,actor_id,first_event_at DESC)
  WHERE state='queued' AND NOT digest;
