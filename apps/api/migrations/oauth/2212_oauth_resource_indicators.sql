-- NULL preserves the default Taskcup audience of grants issued before RFC 8707.
ALTER TABLE oauth_grants ADD COLUMN resource text;
DROP INDEX oauth_active_grant;
CREATE UNIQUE INDEX oauth_active_grant ON oauth_grants(client_id,user_id,resource)
  NULLS NOT DISTINCT WHERE revoked_at IS NULL;

CREATE VIEW oauth_access_audiences AS
  SELECT a.*, g.resource FROM oauth_live_access a JOIN oauth_grants g ON g.id=a.grant_id;
