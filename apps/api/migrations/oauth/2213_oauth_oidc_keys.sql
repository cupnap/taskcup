-- The legacy encrypted signing key is adopted on first use, preserving its kid.
CREATE TABLE oauth_oidc_keys (
  kid text PRIMARY KEY,
  reference text NOT NULL UNIQUE,
  public_jwk jsonb NOT NULL,
  sign_from timestamptz NOT NULL,
  sign_until timestamptz CHECK (sign_until > sign_from)
);
CREATE UNIQUE INDEX oauth_oidc_last_key ON oauth_oidc_keys ((true)) WHERE sign_until IS NULL;
