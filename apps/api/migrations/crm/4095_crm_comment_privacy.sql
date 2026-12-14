ALTER TABLE crm_internal_comments
  ADD COLUMN body_doc jsonb,
  ADD COLUMN body_plain boolean NOT NULL DEFAULT true,
  ADD COLUMN body_version integer NOT NULL DEFAULT 1 CHECK (body_version>0),
  ADD COLUMN edited_at timestamptz,
  ADD COLUMN visibility_kind text NOT NULL DEFAULT 'public' CHECK (visibility_kind IN ('public','group','role')),
  ADD COLUMN visibility_target text,
  ADD COLUMN visibility_project_id uuid;

ALTER TABLE issue_comments ADD COLUMN redacted_at timestamptz;

ALTER TABLE crm_feedback
  ADD COLUMN comment_operation text NOT NULL DEFAULT 'create'
  CHECK (comment_operation IN ('create','make-private','redact'));

ALTER TABLE crm_feedback_comments
  ALTER COLUMN local_id DROP NOT NULL,
  ADD COLUMN force_internal boolean NOT NULL DEFAULT false,
  ADD COLUMN redacted_at timestamptz,
  ADD COLUMN redacted_event_id text,
  ADD COLUMN pending_redacted_body text;
