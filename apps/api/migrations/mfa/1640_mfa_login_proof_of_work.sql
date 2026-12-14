DROP TABLE account_login_captchas;

CREATE TABLE account_login_proof_key (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  secret text NOT NULL DEFAULT gen_random_uuid()::text || gen_random_uuid()::text
);
INSERT INTO account_login_proof_key DEFAULT VALUES;

CREATE TABLE account_login_proofs (
  salt text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
CREATE INDEX account_login_proofs_by_expiry ON account_login_proofs(expires_at);
