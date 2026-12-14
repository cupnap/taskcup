CREATE TABLE push_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1,
  ttl_seconds integer NOT NULL DEFAULT 86400 CHECK (ttl_seconds BETWEEN 60 AND 604800),
  max_age_seconds integer NOT NULL DEFAULT 259200 CHECK (max_age_seconds BETWEEN ttl_seconds AND 604800),
  additional_hosts text[] NOT NULL DEFAULT '{}'
);

INSERT INTO push_policy DEFAULT VALUES;
