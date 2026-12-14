-- Audit attribution survives application removal and access-token retention.
ALTER TABLE audit_entries ADD COLUMN oauth_client_id uuid;
