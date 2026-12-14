CREATE TABLE chat_slack_unfurls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id uuid NOT NULL REFERENCES chat_installations ON DELETE CASCADE,
  event_id text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  available_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','sent','skipped','failed')),
  UNIQUE(installation_id,event_id)
);

CREATE INDEX chat_slack_unfurls_queue ON chat_slack_unfurls(available_at,id) WHERE state='queued';
CREATE INDEX chat_slack_unfurls_cleanup ON chat_slack_unfurls(created_at,id);
