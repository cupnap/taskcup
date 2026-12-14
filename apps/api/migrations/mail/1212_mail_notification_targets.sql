-- Webhook owner notices (1106) and SMTP system notices (1203) both redefined the single-target rule.
ALTER TABLE notifications
  DROP CONSTRAINT notification_has_one_target,
  ADD CONSTRAINT notification_has_one_target CHECK (num_nonnulls(issue_id,sprint_id,system_notice,webhook_id)=1);
