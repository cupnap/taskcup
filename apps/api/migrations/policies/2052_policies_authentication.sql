-- Group membership and domain verification can change between any two requests.
-- Resolve all matching rules at the credential boundary. Empty rules preserve the site policy.
CREATE FUNCTION policy_account_requirements(account uuid)
RETURNS TABLE(require_mfa boolean, require_sso boolean, block_tokens boolean, session_hours integer, password_length integer)
LANGUAGE sql STABLE AS $$
  SELECT coalesce(bool_or(r."requireMfa"),false),coalesce(bool_or(r."requireSso"),false),
    coalesce(bool_or(r."blockTokens"),false),min(r."sessionHours"),max(r."passwordMinLength")
  FROM policy_settings s CROSS JOIN LATERAL jsonb_to_recordset(s.authentication_rules)
    AS r("groupId" uuid,external boolean,"requireMfa" boolean,"requireSso" boolean,
         "blockTokens" boolean,"sessionHours" integer,"passwordMinLength" integer)
  WHERE r."groupId" IN (SELECT m.group_id FROM permission_group_members m WHERE m.user_id=account)
    OR (r.external AND EXISTS (SELECT FROM users u WHERE u.id=account AND NOT u.service_account
      AND NOT EXISTS (SELECT FROM sso_domains d WHERE d.name=split_part(u.email,'@',2) AND d.verified_at IS NOT NULL)))
$$;

ALTER FUNCTION account_requires_mfa(uuid) RENAME TO site_requires_mfa;
CREATE FUNCTION account_requires_mfa(account uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT site_requires_mfa(account) OR (SELECT require_mfa FROM policy_account_requirements(account))
$$;
ALTER FUNCTION sso_required(uuid) RENAME TO site_requires_sso;
CREATE FUNCTION sso_required(account uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT site_requires_sso(account) OR (SELECT require_sso FROM policy_account_requirements(account))
$$;
ALTER FUNCTION sso_personal_tokens_allowed(uuid) RENAME TO site_personal_tokens_allowed;
CREATE FUNCTION sso_personal_tokens_allowed(account uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT site_personal_tokens_allowed(account) AND NOT (SELECT block_tokens FROM policy_account_requirements(account))
$$;
ALTER FUNCTION account_session_expiry(sessions,account_security_policy) RENAME TO site_session_expiry;
CREATE FUNCTION account_session_expiry(s sessions,p account_security_policy) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT least(site_session_expiry(s,p),s.created_at + r.session_hours*interval '1 hour')
  FROM policy_account_requirements(s.user_id) r
$$;
CREATE FUNCTION policy_has_sso_provider() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT FROM sso_policy_providers a JOIN sso_providers p ON a.provider_id=p.id WHERE p.enabled)
    OR (NOT EXISTS (SELECT FROM sso_required_groups) AND NOT EXISTS (SELECT FROM policy_settings s
      CROSS JOIN LATERAL jsonb_array_elements(s.authentication_rules) r WHERE (r->>'requireSso')::boolean))
$$;
