ALTER TABLE notifications
  DROP CONSTRAINT notification_has_one_target,
  ADD COLUMN webhook_id uuid,
  ADD COLUMN webhook_reason text,
  ADD CONSTRAINT notification_has_one_target CHECK (num_nonnulls(issue_id,sprint_id,webhook_id)=1),
  ADD CONSTRAINT notification_webhook_reason CHECK (
    CASE WHEN webhook_id IS NULL THEN webhook_reason IS NULL
    ELSE coalesce(webhook_reason IN ('owner_access','actor_access','endpoint_gone','continuous_failures'),false) END
  );
