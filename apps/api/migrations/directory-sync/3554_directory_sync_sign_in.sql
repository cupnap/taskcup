ALTER TABLE sessions ADD COLUMN directory_source_id uuid,
  ADD COLUMN directory_revision integer,
  ADD CONSTRAINT sessions_directory_source_id_fkey
    FOREIGN KEY (directory_source_id) REFERENCES directory_sync_sources ON DELETE CASCADE NOT VALID,
  ADD CONSTRAINT sessions_directory_identity_check
    CHECK ((directory_source_id IS NULL)=(directory_revision IS NULL) AND
      (sso_provider_id IS NULL OR directory_source_id IS NULL)) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.sessions.directory_source_fk','sessions','sessions_directory_source_id_fkey'),
  ('schema.sessions.directory_identity','sessions','sessions_directory_identity_check');

ALTER TABLE mfa_factor_challenges ADD COLUMN directory_source_id uuid REFERENCES directory_sync_sources ON DELETE CASCADE,
  ADD COLUMN directory_revision integer,
  ADD CHECK ((directory_source_id IS NULL)=(directory_revision IS NULL) AND
    (sso_provider_id IS NULL OR directory_source_id IS NULL));

CREATE TABLE directory_sync_proxy_nonces (
  digest text PRIMARY KEY,
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '2 minutes'
);
CREATE INDEX directory_sync_proxy_expiry ON directory_sync_proxy_nonces(expires_at);

CREATE FUNCTION directory_login_allowed(source uuid,person uuid,revision integer) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT FROM directory_sync_sources s JOIN directory_sync_users d ON d.source_id=s.id
    JOIN users u ON u.id=d.user_id
    WHERE s.id=source AND s.revision=$3 AND s.enabled AND s.provider IN ('ldap','crowd')
      AND d.user_id=person AND d.removed_at IS NULL AND u.active AND u.deleted_at IS NULL
      AND NOT u.sysadmin AND NOT u.service_account AND NOT sso_required(u.id)
      AND NOT EXISTS(SELECT FROM sso_domains v WHERE v.name=split_part(u.email,'@',2)
        AND v.verified_at IS NOT NULL AND v.provider_id IS NOT NULL))
$$;

CREATE OR REPLACE FUNCTION sso_local_allowed(account users) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (SELECT FROM directory_sync_users WHERE user_id=account.id)
    AND (NOT sso_required(account.id) OR (account.sysadmin AND coalesce(account.sso_recovery_until>statement_timestamp(),false)))
$$;

CREATE FUNCTION session_identity_allowed(s sessions,u users) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN s.directory_source_id IS NOT NULL THEN directory_login_allowed(s.directory_source_id,u.id,s.directory_revision)
    WHEN s.sso_provider_id IS NOT NULL THEN sso_provider_allowed(s.sso_provider_id,u.email,u.id)
    ELSE sso_local_allowed(u) END
$$;

CREATE OR REPLACE FUNCTION policy_limit_sessions(accounts uuid[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM sessions s USING users u WHERE u.id=s.user_id AND (accounts IS NULL OR s.user_id=ANY(accounts)) AND
    ((NOT s.mfa_verified AND account_requires_mfa(s.user_id)) OR NOT session_identity_allowed(s,u));
  UPDATE sessions s SET expires_at=account_session_expiry(s,p) FROM account_security_policy p
    WHERE (accounts IS NULL OR s.user_id=ANY(accounts)) AND s.expires_at>account_session_expiry(s,p);
END $$;
