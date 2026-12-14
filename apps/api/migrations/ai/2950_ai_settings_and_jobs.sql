CREATE TABLE ai_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1,
  enabled boolean NOT NULL DEFAULT false,
  features text[] NOT NULL DEFAULT '{}',
  monthly_user_credits integer NOT NULL DEFAULT 25 CHECK (monthly_user_credits BETWEEN 1 AND 1000000),
  monthly_site_credits integer NOT NULL DEFAULT 2500 CHECK (monthly_site_credits BETWEEN 1 AND 100000000),
  provider text CHECK (provider IN ('openai','anthropic','ollama')),
  endpoint text,
  model text,
  embedding_model text,
  embedding_provider text CHECK (embedding_provider IN ('openai','ollama')),
  embedding_endpoint text
);
INSERT INTO ai_settings DEFAULT VALUES;

CREATE TABLE ai_monthly_site_usage (
  month date PRIMARY KEY,
  credits integer NOT NULL DEFAULT 0 CHECK (credits >= 0),
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0)
);
CREATE TABLE ai_monthly_user_usage (
  month date NOT NULL,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  credits integer NOT NULL DEFAULT 0 CHECK (credits >= 0),
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  PRIMARY KEY (user_id,month)
);
CREATE TABLE ai_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users ON DELETE SET NULL,
  credential jsonb NOT NULL,
  feature text NOT NULL CHECK (feature IN ('description','summary','tql','breakdown','definition','releaseNotes','similar')),
  settings_version integer NOT NULL,
  month date NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','sending','succeeded','failed')),
  error text,
  available_at timestamptz NOT NULL DEFAULT 'infinity',
  expires_at timestamptz NOT NULL DEFAULT (statement_timestamp() + interval '24 hours'),
  attempts integer NOT NULL DEFAULT 0,
  charged boolean NOT NULL DEFAULT false,
  lease uuid
);
CREATE INDEX ai_jobs_pending ON ai_jobs(available_at,id) WHERE status IN ('queued','running','sending');
CREATE INDEX ai_jobs_user_pending ON ai_jobs(user_id) WHERE status IN ('queued','running','sending');
CREATE INDEX ai_jobs_expiry ON ai_jobs(expires_at,id);
CREATE INDEX ai_jobs_deleted_user ON ai_jobs(expires_at,id) WHERE user_id IS NULL;
