ALTER TABLE incident_connections
  ADD COLUMN sentry_base_url text,
  ADD COLUMN sentry_organization text,
  ADD CONSTRAINT incident_sentry_organization CHECK (
    (sentry_base_url IS NULL AND sentry_organization IS NULL) OR
    (provider='sentry' AND sentry_base_url IS NOT NULL AND sentry_organization IS NOT NULL)
  );
