CREATE TABLE peer_sync_worklog_origins (
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  source_id uuid NOT NULL,
  worklog_id uuid NOT NULL,
  PRIMARY KEY (issue_id,source_id),
  UNIQUE (issue_id,worklog_id)
);

CREATE TABLE peer_sync_attachment_origins (
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  source_id uuid NOT NULL,
  attachment_id uuid NOT NULL,
  PRIMARY KEY (issue_id,source_id),
  UNIQUE (issue_id,attachment_id)
);

CREATE TABLE peer_sync_native_items (
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('comment','worklog','attachment')),
  item_id uuid NOT NULL,
  PRIMARY KEY (issue_id,kind,item_id)
);

INSERT INTO peer_sync_worklog_origins(issue_id,source_id,worklog_id)
SELECT DISTINCT ON (issue_id,source_id) issue_id,source_id,worklog_id
FROM peer_sync_worklog_receipts
WHERE source_id IS NOT NULL
ORDER BY issue_id,source_id,created_at,request_id
ON CONFLICT DO NOTHING;

INSERT INTO peer_sync_native_items(issue_id,kind,item_id)
SELECT b.issue_id,i.kind,i.local_id
FROM peer_sync_items i JOIN peer_sync_bindings b ON b.id=i.binding_id
WHERE i.kind IN ('comment','worklog','attachment') AND i.origin='taskcup'
ON CONFLICT DO NOTHING;

-- A synchronized attachment has no old separate receipt. Recover the origin
-- of a copy made by the reconciler from its existing item mapping.
INSERT INTO peer_sync_attachment_origins(issue_id,source_id,attachment_id)
SELECT b.issue_id,i.remote_id::uuid,i.local_id
FROM peer_sync_items i JOIN peer_sync_bindings b ON b.id=i.binding_id
JOIN peer_sites s ON s.id=b.site_id
WHERE i.kind='attachment' AND i.origin='remote' AND s.provider='taskcup'
  AND pg_input_is_valid(i.remote_id,'uuid')
ON CONFLICT DO NOTHING;
