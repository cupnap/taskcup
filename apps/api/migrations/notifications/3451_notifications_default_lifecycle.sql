UPDATE notification_schemes
SET version=version+1,
    rules='{
      "deleted": ["watchers","assignee","author"],
      "commentEdited": ["watchers","assignee","author"],
      "commentDeleted": ["watchers","assignee","author"]
    }'::jsonb || rules
WHERE id='00000000-0000-4000-8000-000000000007'
  AND NOT (rules ?& ARRAY['deleted','commentEdited','commentDeleted']);
