ALTER TABLE webhook_subscriptions ADD COLUMN oauth_trigger text;
-- Every existing row has NULL in the new column. Enforce the rule on writes without scanning the subscriptions under the DDL lock.
ALTER TABLE webhook_subscriptions ADD CONSTRAINT webhook_oauth_trigger_check CHECK (
  oauth_trigger IS NULL OR (oauth_grant_id IS NOT NULL AND CASE oauth_trigger
    WHEN 'issueTransitioned' THEN events = ARRAY['issue.updated']::text[]
    WHEN 'versionCreated' THEN events = ARRAY['releases.changed']::text[]
    ELSE false END)
) NOT VALID;
