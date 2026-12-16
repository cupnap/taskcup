ALTER TABLE peer_sites DROP CONSTRAINT peer_sites_provider_check,
  ADD CONSTRAINT peer_sites_provider_check CHECK (provider ~ '^[a-z][a-z0-9-]{0,62}$') NOT VALID;
