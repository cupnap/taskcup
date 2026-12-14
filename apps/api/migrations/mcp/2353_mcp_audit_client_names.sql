-- Preserve the registered identity at the time of access, including after client deletion.
CREATE TABLE mcp_audit_clients (
  entry_id uuid PRIMARY KEY REFERENCES audit_entries ON DELETE CASCADE,
  client_name text NOT NULL
);

CREATE FUNCTION mcp_audit_client_name(client_id uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT name FROM oauth_clients WHERE id=client_id AND char_length(name) BETWEEN 1 AND 120
    AND name !~ '(trk|toa|tor|toc|tov|ocs)_[A-Za-z0-9_-]{43}'
$$;

INSERT INTO mcp_audit_clients(entry_id,client_name)
  SELECT a.id,n.name FROM audit_entries a
  CROSS JOIN LATERAL (SELECT mcp_audit_client_name(a.oauth_client_id) AS name) n
  WHERE a.via='mcp' AND a.oauth_client_id IS NOT NULL AND n.name IS NOT NULL;

CREATE FUNCTION mcp_capture_audit_client() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE registered_name text := mcp_audit_client_name(NEW.oauth_client_id);
BEGIN
  IF registered_name IS NOT NULL THEN
    INSERT INTO mcp_audit_clients(entry_id,client_name) VALUES(NEW.id,registered_name);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER mcp_audit_client AFTER INSERT ON audit_entries FOR EACH ROW
  WHEN (NEW.via='mcp' AND NEW.oauth_client_id IS NOT NULL) EXECUTE FUNCTION mcp_capture_audit_client();
