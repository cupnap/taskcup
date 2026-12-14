ALTER TABLE oauth_policy ADD COLUMN site_id uuid NOT NULL DEFAULT gen_random_uuid();

CREATE TABLE oauth_reviews (
  token_hash text PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions ON DELETE CASCADE,
  request_hash text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '10 minutes'
);
CREATE INDEX oauth_reviews_expiry ON oauth_reviews(expires_at);
CREATE INDEX oauth_reviews_session ON oauth_reviews(session_id);
CREATE INDEX oauth_families_retention ON oauth_families(created_at,id);
CREATE INDEX oauth_codes_family ON oauth_codes(family_id);
CREATE INDEX oauth_access_expiry ON oauth_access_tokens(expires_at,id);
