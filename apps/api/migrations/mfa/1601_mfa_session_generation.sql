CREATE TABLE account_login_captchas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket text NOT NULL,
  address text NOT NULL,
  answer_hash text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '5 minutes'
);
CREATE INDEX account_login_captchas_by_expiry ON account_login_captchas(expires_at);

CREATE FUNCTION account_session_expiry(s sessions, p account_security_policy)
  RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$
  SELECT least(s.expires_at, s.created_at+CASE WHEN s.remembered
    THEN p.remember_days*interval '24 hours' ELSE p.session_hours*interval '1 hour' END)
$$;

CREATE FUNCTION account_session_live(s sessions, p account_security_policy)
  RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT account_session_expiry(s,p)>statement_timestamp()
    AND (p.idle_minutes=0 OR s.last_seen_at+p.idle_minutes*interval '1 minute'>statement_timestamp())
    AND (s.mfa_verified OR NOT account_requires_mfa(s.user_id))
$$;

CREATE FUNCTION account_session_live(s sessions) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT account_session_live(s,p) FROM account_security_policy p
$$;
