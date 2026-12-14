CREATE TABLE api_limit_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1,
  settings jsonb NOT NULL DEFAULT '{"pointsPerHour":null,"burst":null,"issue":null,"user":null,"session":null,"exemptUserIds":[],"userOverrides":{}}'
);
INSERT INTO api_limit_policy DEFAULT VALUES;

CREATE TABLE api_limit_counters (
  kind text NOT NULL,
  subject text NOT NULL,
  owner uuid,
  version integer NOT NULL,
  credit double precision NOT NULL DEFAULT 0,
  measured_at double precision NOT NULL DEFAULT 0,
  write_times double precision[] NOT NULL DEFAULT '{}',
  expires_at timestamptz NOT NULL,
  restricted_until timestamptz,
  PRIMARY KEY (kind,subject)
);
CREATE INDEX api_limit_expiry ON api_limit_counters(expires_at,kind,subject);
CREATE INDEX api_limit_restricted ON api_limit_counters(restricted_until DESC,kind,subject)
  WHERE restricted_until IS NOT NULL;
