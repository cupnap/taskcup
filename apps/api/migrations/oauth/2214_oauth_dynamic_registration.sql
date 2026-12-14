ALTER TABLE oauth_clients ADD COLUMN dynamic_registration boolean NOT NULL DEFAULT false;

-- The registration transaction records its client ID before the wire response is serialized.
UPDATE oauth_clients c SET dynamic_registration=true,distributed=c.approved
WHERE EXISTS (SELECT FROM audit_entries a WHERE a.action='oauth.register' AND a.object_id=c.id);

UPDATE oauth_grants g SET revoked_at=statement_timestamp() FROM oauth_clients c
WHERE c.id=g.client_id AND c.dynamic_registration AND NOT c.distributed
  AND c.owner_id<>g.user_id AND g.revoked_at IS NULL;

ALTER TABLE oauth_clients ADD CONSTRAINT oauth_dcr_distribution
  CHECK (NOT dynamic_registration OR approved=distributed);
