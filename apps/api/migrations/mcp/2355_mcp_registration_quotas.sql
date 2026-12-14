-- Keep the address in the audit log. Only the rate limiter groups IPv6 hosts by /64.
CREATE FUNCTION mcp_registration_network(address inet) RETURNS cidr
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT network(set_masklen(address,CASE family(address) WHEN 6 THEN 64 ELSE 32 END))
$$;

CREATE INDEX mcp_unused_registrations ON oauth_clients(created_at,id) WHERE owner_id IS NULL AND NOT approved;
CREATE INDEX oauth_grants_by_client ON oauth_grants(client_id);
