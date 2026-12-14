ALTER TABLE api_tokens ADD COLUMN revoked_at timestamptz;
CREATE INDEX api_tokens_retention ON api_tokens (least(expires_at, revoked_at), id);
