CREATE TABLE chat_installations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider IN ('slack','teams')),
  name text NOT NULL,
  app_id text NOT NULL,
  client_id text,
  tenant_id text,
  bot_id text,
  CHECK ((provider='slack' AND client_id IS NOT NULL) OR (provider='teams' AND client_id IS NULL AND tenant_id IS NOT NULL)),
  UNIQUE (provider, app_id, tenant_id)
);

CREATE UNIQUE INDEX chat_slack_app_unique ON chat_installations(app_id) WHERE provider='slack';

CREATE TABLE chat_oauth_states (
  state_hash text PRIMARY KEY,
  installation_id uuid NOT NULL REFERENCES chat_installations ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  session_id uuid NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '10 minutes'
);
CREATE INDEX chat_oauth_states_expiry ON chat_oauth_states (expires_at);

CREATE TABLE chat_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id uuid NOT NULL REFERENCES chat_installations ON DELETE CASCADE,
  external_id text NOT NULL,
  name text NOT NULL,
  external_user text,
  service_url text,
  UNIQUE (installation_id, external_id),
  UNIQUE (installation_id, id)
);

CREATE TABLE chat_link_proofs (
  code_hash text PRIMARY KEY,
  installation_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  external_user text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '10 minutes',
  FOREIGN KEY (installation_id, conversation_id) REFERENCES chat_conversations (installation_id,id) ON DELETE CASCADE,
  UNIQUE (installation_id,external_user)
);
CREATE INDEX chat_link_proofs_expiry ON chat_link_proofs (expires_at);

CREATE TABLE chat_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  external_user text NOT NULL,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  notifications boolean NOT NULL DEFAULT true,
  security_alerts boolean NOT NULL DEFAULT false,
  notifications_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  security_alerts_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  FOREIGN KEY (installation_id, conversation_id) REFERENCES chat_conversations (installation_id,id) ON DELETE CASCADE,
  UNIQUE (installation_id,external_user),
  UNIQUE (installation_id,user_id)
);
CREATE INDEX chat_links_account ON chat_links (user_id,id);
CREATE INDEX chat_notification_links ON chat_links (user_id,id) WHERE notifications;

CREATE TABLE chat_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES chat_conversations ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  query text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  events text[] NOT NULL,
  UNIQUE (project_id, conversation_id)
);

CREATE TABLE chat_project_channels (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES chat_conversations ON DELETE CASCADE,
  PRIMARY KEY (project_id,conversation_id)
);

CREATE INDEX chat_project_channels_conversation ON chat_project_channels (conversation_id);
