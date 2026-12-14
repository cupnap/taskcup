-- Scope transitions can invalidate an issued session and later restore the account's eligibility.
-- Persist the earliest deadline and retire its old proof at the point of transition.
CREATE FUNCTION policy_limit_sessions(accounts uuid[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM sessions s USING users u WHERE u.id=s.user_id AND (accounts IS NULL OR s.user_id=ANY(accounts)) AND (
    (NOT s.mfa_verified AND account_requires_mfa(s.user_id)) OR
    (s.sso_provider_id IS NULL AND NOT sso_local_allowed(u)) OR
    (s.sso_provider_id IS NOT NULL AND NOT sso_provider_allowed(s.sso_provider_id,u.email,u.id)));
  UPDATE sessions s SET expires_at=account_session_expiry(s,p) FROM account_security_policy p
    WHERE (accounts IS NULL OR s.user_id=ANY(accounts)) AND s.expires_at>account_session_expiry(s,p);
END $$;

CREATE FUNCTION policy_group_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE accounts uuid[];
BEGIN
  SELECT array_agg(DISTINCT m.user_id) INTO accounts FROM new_members m WHERE m.group_id IN (
    SELECT (r->>'groupId')::uuid FROM policy_settings s CROSS JOIN LATERAL jsonb_array_elements(s.authentication_rules) r
    WHERE r->>'groupId' IS NOT NULL);
  IF accounts IS NOT NULL THEN PERFORM policy_limit_sessions(accounts); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER policy_group_scope AFTER INSERT ON permission_group_members
  REFERENCING NEW TABLE AS new_members FOR EACH STATEMENT EXECUTE FUNCTION policy_group_sessions();
CREATE TRIGGER policy_moved_group_scope AFTER UPDATE ON permission_group_members
  REFERENCING NEW TABLE AS new_members FOR EACH STATEMENT EXECUTE FUNCTION policy_group_sessions();

CREATE FUNCTION policy_domain_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE accounts uuid[];
BEGIN
  IF OLD.verified_at IS NOT NULL AND EXISTS (SELECT FROM policy_settings s
      CROSS JOIN LATERAL jsonb_array_elements(s.authentication_rules) r WHERE (r->>'external')::boolean) THEN
    SELECT array_agg(DISTINCT s.user_id) INTO accounts FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE split_part(u.email,'@',2)=OLD.name;
    IF accounts IS NOT NULL THEN PERFORM policy_limit_sessions(accounts); END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER policy_domain_scope AFTER DELETE OR UPDATE OF verified_at,name ON sso_domains
  FOR EACH ROW EXECUTE FUNCTION policy_domain_sessions();
