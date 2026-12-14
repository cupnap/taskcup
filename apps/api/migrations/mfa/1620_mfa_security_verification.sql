CREATE TABLE security_verification_limits (
  bucket text PRIMARY KEY,
  attempts integer NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX security_verification_limits_expiry ON security_verification_limits(expires_at);

ALTER TABLE mail_delivery
  ADD COLUMN security_kind text CHECK (security_kind IN (
    'password-reset','token-verification','new-device','password-changed','token-created','factor-changed'
  )),
  ADD COLUMN security_address_hash text,
  ADD COLUMN security_address_verified_at timestamptz,
  ADD CONSTRAINT mail_security_delivery_shape CHECK (
    (security_kind IS NULL AND security_address_hash IS NULL AND security_address_verified_at IS NULL) OR
    (security_kind IS NOT NULL AND security_address_hash IS NOT NULL AND security_address_verified_at IS NOT NULL
      AND test_to IS NULL
      AND NOT verify_address AND issue_id IS NULL AND NOT digest)
  );

ALTER TABLE account_links
  DROP CONSTRAINT account_links_purpose_check,
  ADD COLUMN mail_delivery_id uuid REFERENCES mail_delivery ON DELETE CASCADE,
  ADD CONSTRAINT account_links_purpose_check CHECK (
    purpose IN ('invite','reset','self-reset') AND (purpose='self-reset')=(mail_delivery_id IS NOT NULL)
  );
CREATE UNIQUE INDEX account_links_by_delivery ON account_links(mail_delivery_id) WHERE mail_delivery_id IS NOT NULL;

ALTER TABLE sessions
  ADD COLUMN token_verified_address_hash text,
  ADD COLUMN token_verified_address_at timestamptz;

CREATE TABLE token_verification_challenges (
  session_id uuid PRIMARY KEY REFERENCES sessions ON DELETE CASCADE,
  delivery_id uuid NOT NULL UNIQUE REFERENCES mail_delivery ON DELETE CASCADE,
  session_generation bigint NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp() + interval '10 minutes'
);
CREATE INDEX token_verification_challenges_expiry ON token_verification_challenges(expires_at);
