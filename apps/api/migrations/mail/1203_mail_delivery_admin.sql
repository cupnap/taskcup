ALTER TABLE mail_delivery
  ADD COLUMN last_error text,
  ADD COLUMN retry_requested_at timestamptz,
  ADD COLUMN recipient_at_attempt text;
CREATE INDEX mail_delivery_state_recent ON mail_delivery(state,created_at DESC,id DESC);
CREATE INDEX mail_delivery_recent ON mail_delivery(created_at DESC,id DESC);

ALTER TABLE mail_smtp
  ADD COLUMN last_error text,
  ADD COLUMN permanent_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN unsubscribe_address text;

ALTER TABLE notifications
  ALTER COLUMN actor_id DROP NOT NULL,
  DROP CONSTRAINT notification_has_one_target,
  ADD COLUMN system_notice text,
  ADD CONSTRAINT notification_has_one_target CHECK (num_nonnulls(issue_id,sprint_id,system_notice)=1);
