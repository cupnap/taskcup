CREATE TABLE mcp_upload_readers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  slot smallint NOT NULL CHECK (slot IN (1,2)),
  expires_at timestamptz NOT NULL,
  UNIQUE(owner_id,slot)
);
CREATE INDEX mcp_upload_readers_expiry ON mcp_upload_readers(expires_at);

-- Apply the new session cap to credentials created before the transport upgrade.
WITH ranked AS (
  SELECT id,row_number() OVER(PARTITION BY owner_id,credential ORDER BY expires_at DESC,id DESC) AS position
  FROM mcp_sessions
)
DELETE FROM mcp_sessions USING ranked WHERE ranked.id=mcp_sessions.id AND ranked.position>20;
