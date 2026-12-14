CREATE TABLE mail_smtp (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  host text NOT NULL,
  port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  security text NOT NULL CHECK (security IN ('tls','starttls')),
  username text NOT NULL,
  sender text NOT NULL,
  dkim_domain text,
  dkim_selector text,
  retry_after timestamptz
);

CREATE TABLE mail_preferences (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  digest text NOT NULL DEFAULT 'instant' CHECK (digest IN ('instant','daily')),
  events jsonb NOT NULL
);

CREATE TABLE mail_source_events (
  event_id uuid PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX mail_source_events_age ON mail_source_events(received_at);

CREATE TABLE mail_delivery (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  test_to text,
  group_key text,
  items jsonb NOT NULL DEFAULT '[]',
  digest boolean NOT NULL DEFAULT false,
  issue_id uuid REFERENCES issues ON DELETE SET NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','preparing','retry','sending','sent','skipped','failed','uncertain')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  lease_until timestamptz,
  lease_id uuid
);
CREATE UNIQUE INDEX mail_delivery_group ON mail_delivery(group_key) WHERE state='queued';
CREATE INDEX mail_delivery_ready ON mail_delivery(available_at,id) WHERE state IN ('queued','retry');
CREATE INDEX mail_delivery_leases ON mail_delivery(lease_until) WHERE state IN ('preparing','sending');
CREATE INDEX mail_delivery_thread ON mail_delivery(user_id,issue_id,completed_at,id) WHERE state='sent';
CREATE INDEX mail_delivery_age ON mail_delivery(completed_at);
