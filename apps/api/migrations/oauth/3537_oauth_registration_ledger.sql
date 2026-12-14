-- Registration quotas keep their own ledger: audit coverage settings must not change them.
CREATE TABLE oauth_registration_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  at timestamptz NOT NULL DEFAULT statement_timestamp(),
  actor_id uuid,
  ip inet
);
CREATE INDEX oauth_registration_ledger_time ON oauth_registration_ledger(at,id);
INSERT INTO oauth_registration_ledger(at,actor_id,ip)
SELECT at,actor_id,ip FROM audit_entries WHERE action='oauth.register' AND at>statement_timestamp()-interval '24 hours';
