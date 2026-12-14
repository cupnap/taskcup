ALTER TABLE notifications
  DROP CONSTRAINT notification_has_one_target,
  ADD COLUMN release_version_id uuid,
  ADD CONSTRAINT notification_has_one_target
    CHECK (num_nonnulls(issue_id,sprint_id,system_notice,webhook_id,release_version_id)=1) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.notifications.one_target','notifications','notification_has_one_target');

UPDATE notification_schemes
SET rules='{"versionReleased":["releaseApprovers"],"versionApprovalRequested":["releaseApprovers"]}'::jsonb || rules;
