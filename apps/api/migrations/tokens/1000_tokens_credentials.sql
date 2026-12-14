ALTER TABLE users ADD COLUMN service_account boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT service_account_identity CHECK (NOT service_account OR (password_hash IS NULL AND NOT sysadmin));
ALTER TABLE users ALTER COLUMN status SET EXPRESSION AS (
  CASE WHEN NOT active THEN 'inactive' WHEN password_hash IS NULL AND NOT service_account THEN 'invited' ELSE 'active' END
);
CREATE TABLE api_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  name text NOT NULL,
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  last_used_ip inet
);
CREATE INDEX api_tokens_owner ON api_tokens(owner_id,created_at DESC,id);
CREATE INDEX api_tokens_created ON api_tokens(created_at DESC,id);
