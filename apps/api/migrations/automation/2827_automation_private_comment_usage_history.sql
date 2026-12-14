-- Recover private executions still present in the journal before the counter
-- was installed. Charges recorded after installation are counted by the trigger.
WITH boundary AS (
  SELECT applied_at,date_trunc('month',applied_at AT TIME ZONE 'UTC') AS month
  FROM taskcup_migrations WHERE name='2826_automation_private_comment_usage.sql'
), entries AS (
  SELECT r.project_id,b.month::date,count(*) AS executions
  FROM boundary b JOIN automation_runs r ON r.created_at>=b.month AT TIME ZONE 'UTC'
    AND coalesce(r.finished_at,r.created_at)<b.applied_at
  WHERE r.project_id IS NOT NULL AND r.queue_owner IS NOT NULL AND r.steps>0
    AND (r.context->'commentSource') ?| ARRAY['commentAccess','commentNextAccess','commentRunAccess']
  GROUP BY r.project_id,b.month
)
UPDATE automation_project_usage u SET private_comment_executions=least(u.executions,u.private_comment_executions+e.executions)
FROM entries e WHERE u.month=e.month AND u.queue_owner=e.project_id;
