CREATE TABLE oauth_client_usage (
  client_id uuid PRIMARY KEY REFERENCES oauth_clients ON DELETE CASCADE,
  issued_tokens bigint NOT NULL,
  last_issued_at timestamptz NOT NULL
);
INSERT INTO oauth_client_usage(client_id,issued_tokens,last_issued_at)
SELECT g.client_id,count(*),max(a.expires_at - interval '1 hour')
FROM oauth_access_tokens a JOIN oauth_families f ON f.id=a.family_id JOIN oauth_grants g ON g.id=f.grant_id
GROUP BY g.client_id;
CREATE FUNCTION oauth_record_issuance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO oauth_client_usage(client_id,issued_tokens,last_issued_at)
    SELECT g.client_id,1,statement_timestamp() FROM oauth_families f JOIN oauth_grants g ON g.id=f.grant_id
    WHERE f.id=NEW.family_id
    ON CONFLICT(client_id) DO UPDATE SET issued_tokens=oauth_client_usage.issued_tokens+1,
      last_issued_at=greatest(oauth_client_usage.last_issued_at,excluded.last_issued_at);
  RETURN NEW;
END $$;
CREATE TRIGGER oauth_issue AFTER INSERT ON oauth_access_tokens FOR EACH ROW EXECUTE FUNCTION oauth_record_issuance();
