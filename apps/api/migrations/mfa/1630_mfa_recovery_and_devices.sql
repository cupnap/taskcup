ALTER TABLE mfa_factor_challenges DROP CONSTRAINT mfa_factor_challenges_purpose_check,
  ADD CONSTRAINT mfa_factor_challenges_purpose_check CHECK (
    purpose IN ('totp-login','totp-enroll','totp-setup','passkey-register','passkey-login','passkey-password')
  );

ALTER TABLE mail_delivery DROP CONSTRAINT mail_delivery_security_kind_check,
  ADD CONSTRAINT mail_delivery_security_kind_check CHECK (security_kind IN (
    'password-reset','token-verification','new-device','password-changed','token-created','factor-changed','factor-reset'
  ));

ALTER TABLE sessions ADD COLUMN device_os text NOT NULL DEFAULT 'other', ADD COLUMN client_ip inet;
