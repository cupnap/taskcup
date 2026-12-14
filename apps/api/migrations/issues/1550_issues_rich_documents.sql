-- Rich text is stored next to the searchable text. A NULL document means the
-- text column still holds legacy Markdown, which is converted when read.
ALTER TABLE issues ADD COLUMN description_doc jsonb;
ALTER TABLE issue_comments ADD COLUMN body_doc jsonb;

CREATE TABLE issue_checklist_items (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  local_id text NOT NULL CHECK (local_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  position integer NOT NULL CHECK (position >= 0),
  done boolean NOT NULL,
  text text NOT NULL,
  assignee_ids uuid[] NOT NULL DEFAULT '{}',
  due_date date,
  PRIMARY KEY (issue_id, local_id)
);
CREATE INDEX issue_checklist_open ON issue_checklist_items(issue_id) WHERE NOT done;
CREATE INDEX issue_checklist_open_assignees ON issue_checklist_items USING gin(assignee_ids) WHERE NOT done;
