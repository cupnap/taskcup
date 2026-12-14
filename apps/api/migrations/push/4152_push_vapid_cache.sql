CREATE TABLE push_vapid_cache (
  reference text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
CREATE INDEX push_vapid_cache_expiry ON push_vapid_cache(expires_at,reference);
