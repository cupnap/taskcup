ALTER TABLE boards DROP CONSTRAINT boards_swimlanes_check;
ALTER TABLE boards ADD CONSTRAINT boards_swimlanes_check
  CHECK (swimlanes IN ('none','assignee','epic','priority','project'));
