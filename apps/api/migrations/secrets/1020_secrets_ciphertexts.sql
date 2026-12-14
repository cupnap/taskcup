CREATE TABLE integration_secrets (
  namespace text NOT NULL,
  reference text NOT NULL,
  key_id text NOT NULL,
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext bytea NOT NULL,
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  PRIMARY KEY(namespace, reference)
);
