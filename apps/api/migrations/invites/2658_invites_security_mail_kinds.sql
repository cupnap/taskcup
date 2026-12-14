ALTER TABLE mail_delivery DROP CONSTRAINT mail_delivery_security_kind_check,
  ADD CONSTRAINT mail_delivery_security_kind_check CHECK (security_kind IN (
    'password-reset','token-verification','new-device','password-changed','token-created','factor-changed','factor-reset',
    'sso-claimed','sso-released','sso-grace','oauth-refresh-reuse','oauth-code-reuse','invitation'
  )) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.mail_delivery.security_kind','mail_delivery','mail_delivery_security_kind_check')
ON CONFLICT(name) DO UPDATE SET completed_at=NULL,updated_at=now();
