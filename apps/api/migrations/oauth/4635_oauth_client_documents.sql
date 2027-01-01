-- A client that identifies itself by the HTTPS address of its metadata document keeps an ordinary
-- row, so consent, audit and administrator review work as they do for a registered client.
ALTER TABLE oauth_clients ADD COLUMN metadata_url text,
  ADD COLUMN metadata_refresh_at timestamptz,
  ADD COLUMN metadata_valid_until timestamptz,
  ADD CONSTRAINT oauth_client_document CHECK (CASE WHEN metadata_url IS NULL
    THEN metadata_refresh_at IS NULL AND metadata_valid_until IS NULL
    ELSE owner_id IS NULL AND auth_method='none' AND metadata_refresh_at IS NOT NULL AND metadata_valid_until IS NOT NULL END);
CREATE UNIQUE INDEX oauth_client_documents ON oauth_clients(metadata_url) WHERE metadata_url IS NOT NULL;
