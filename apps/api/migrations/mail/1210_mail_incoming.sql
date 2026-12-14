CREATE TABLE mail_inbox_handlers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  host text NOT NULL,
  port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  username text NOT NULL,
  address text NOT NULL,
  folder text NOT NULL,
  success_folder text,
  error_folder text NOT NULL,
  interval_seconds integer NOT NULL CHECK (interval_seconds BETWEEN 15 AND 3600),
  enabled boolean NOT NULL,
  create_issue boolean NOT NULL,
  comment_on_reply boolean NOT NULL,
  issue_type_id uuid REFERENCES issue_types ON DELETE SET NULL,
  component_id uuid,
  unknown_sender text NOT NULL CHECK (unknown_sender IN ('reject','serviceAccount')),
  service_account_id uuid REFERENCES users ON DELETE SET NULL,
  require_authentication boolean NOT NULL,
  authserv_id text,
  sender_limit_per_hour integer NOT NULL CHECK (sender_limit_per_hour BETWEEN 1 AND 600),
  inbox_version uuid NOT NULL DEFAULT gen_random_uuid(),
  uid_validity text,
  acknowledged_uid bigint NOT NULL DEFAULT 0 CHECK (acknowledged_uid>=0),
  failures integer NOT NULL DEFAULT 0 CHECK (failures>=0),
  next_poll_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_check_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  check_id uuid,
  lease_id uuid,
  lease_until timestamptz,
  UNIQUE(host,port,username,folder)
);
CREATE INDEX mail_inbox_handlers_project ON mail_inbox_handlers(project_id,id);
CREATE INDEX mail_inbox_handlers_poll ON mail_inbox_handlers(next_poll_at,id) WHERE enabled;
CREATE INDEX mail_inbox_handlers_check ON mail_inbox_handlers(next_check_at,id) WHERE check_id IS NOT NULL;

CREATE TABLE mail_inbox_receipts (
  handler_id uuid NOT NULL REFERENCES mail_inbox_handlers ON DELETE CASCADE,
  inbox_version uuid NOT NULL,
  uid_validity text NOT NULL,
  uid bigint NOT NULL,
  message_hash bytea,
  sender_hash bytea,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL CHECK (status IN ('success','rejected','error','ignored')),
  PRIMARY KEY(handler_id,inbox_version,uid_validity,uid)
);
CREATE UNIQUE INDEX mail_inbox_message_once ON mail_inbox_receipts(handler_id,message_hash) WHERE message_hash IS NOT NULL;
CREATE INDEX mail_inbox_sender_hour ON mail_inbox_receipts(handler_id,sender_hash,at) WHERE sender_hash IS NOT NULL;
CREATE INDEX mail_inbox_receipts_at ON mail_inbox_receipts(at);

CREATE TABLE mail_inbox_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  handler_id uuid NOT NULL REFERENCES mail_inbox_handlers ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  kind text NOT NULL CHECK (kind IN ('connection','message')),
  status text NOT NULL CHECK (status IN ('success','rejected','error','ignored')),
  code text NOT NULL,
  issue_id uuid REFERENCES issues ON DELETE SET NULL
);
CREATE INDEX mail_inbox_logs_page ON mail_inbox_logs(handler_id,at DESC,id DESC);
CREATE INDEX mail_inbox_logs_at ON mail_inbox_logs(at);

CREATE TABLE mail_issue_authors (
  issue_id uuid PRIMARY KEY REFERENCES issues ON DELETE CASCADE,
  email text NOT NULL
);
