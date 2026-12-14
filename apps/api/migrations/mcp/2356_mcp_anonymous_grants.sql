-- Access tokens, refresh tokens and pending authorization codes all depend on the live grant.
UPDATE oauth_grants g SET revoked_at=statement_timestamp()
FROM oauth_clients c
WHERE g.client_id=c.id AND g.revoked_at IS NULL AND c.owner_id IS NULL AND NOT c.approved
  AND g.scopes && ARRAY['project:admin','system:admin'];
