ALTER TABLE sso_domains
  ADD COLUMN verification_expires_at timestamptz,
  ADD COLUMN check_due_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '1 day',
  ADD COLUMN check_lease uuid;
CREATE INDEX sso_domains_due ON sso_domains(check_due_at,id) WHERE verified_at IS NOT NULL;
