ALTER TABLE boards ADD COLUMN presentation jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(presentation) = 'object');
ALTER TABLE boards DROP CONSTRAINT boards_swimlanes_check;
ALTER TABLE boards ADD CONSTRAINT boards_swimlanes_check
  CHECK (swimlanes IN ('none','assignee','epic','priority','project','story','subtask','query'));
ALTER TABLE boards DROP CONSTRAINT boards_kind_check;
ALTER TABLE boards ADD CONSTRAINT boards_kind_check CHECK (kind IN ('scrum','kanban','business'));

CREATE TABLE board_issue_covers (
  issue_id uuid PRIMARY KEY REFERENCES issues ON DELETE CASCADE,
  attachment_id uuid NOT NULL REFERENCES issue_attachments ON DELETE CASCADE
);
CREATE INDEX board_issue_covers_attachment ON board_issue_covers(attachment_id);
