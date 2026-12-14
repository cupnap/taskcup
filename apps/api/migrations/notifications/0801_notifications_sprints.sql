ALTER TABLE notifications
  ALTER COLUMN issue_id DROP NOT NULL,
  ADD COLUMN sprint_id uuid,
  ADD CONSTRAINT notification_has_one_target CHECK ((issue_id IS NULL) <> (sprint_id IS NULL));

UPDATE notification_schemes
SET rules='{"sprintStarted":["boardMembers"],"sprintCompleted":["boardMembers"]}'::jsonb || rules;
