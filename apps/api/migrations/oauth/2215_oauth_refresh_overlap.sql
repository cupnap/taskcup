-- Recover the same response using the presented parent secret and this per-rotation nonce.
-- Legacy used refresh tokens have no recoverable response and remain subject to revocation.
ALTER TABLE oauth_refresh_tokens
  ADD COLUMN rotation_nonce bytea,
  ADD COLUMN rotated_scopes text[],
  ADD CONSTRAINT oauth_rotation_result CHECK ((rotation_nonce IS NULL)=(rotated_scopes IS NULL));

ALTER TABLE mail_delivery DROP CONSTRAINT mail_delivery_security_kind_check,
  ADD CONSTRAINT mail_delivery_security_kind_check CHECK (security_kind IN (
    'password-reset','token-verification','new-device','password-changed','token-created','factor-changed','factor-reset',
    'sso-claimed','sso-released','sso-grace','oauth-refresh-reuse','oauth-code-reuse','invitation'
  )) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.mail_delivery.security_kind','mail_delivery','mail_delivery_security_kind_check')
ON CONFLICT(name) DO UPDATE SET completed_at=NULL,updated_at=now();
