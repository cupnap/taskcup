import {webhookEventSchema} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {BulkCompletion} from '../../core/issue-event-projection';

// Keep only work-item references in the aggregate delivery. The standard
// subscriptions retain their usual payload, including each item's own history.
export async function enqueueBulkWebhooks(
  client: Pick<PoolClient,'query'>, event: BulkCompletion, publicTargetSql: string,
) {
  const {rowCount} = await client.query(
    `WITH anchor AS MATERIALIZED (
       SELECT id,created_at,(payload->>'actorId')::uuid AS actor_id,payload->>'kind' AS kind
       FROM outbox_events WHERE id=$1 FOR KEY SHARE
     ), captured AS (
       SELECT b.item_index,b.issue_id AS root_issue_id,b.project_id AS root_project_id,
         change.ordinal,b.writer_xid,change.value->>'type' AS type,change.value->'payload' AS payload
       FROM bulk_task_items b CROSS JOIN LATERAL jsonb_array_elements(b.events) WITH ORDINALITY change(value,ordinal)
       WHERE b.task_id=$2 AND b.error_code IS NULL
     ), targets AS MATERIALIZED (
       SELECT e.type,e.item_index,e.ordinal,e.root_issue_id,e.root_project_id,(e.payload->>'projectId')::uuid AS project_id,
         (e.payload#>>'{movedFrom,projectId}')::uuid AS source_project,(e.payload->>'issueId')::uuid AS issue_id,
         jsonb_strip_nulls((${publicTargetSql}) || jsonb_build_object('writerXid',e.writer_xid::text)) AS item,
         jsonb_strip_nulls(jsonb_build_object('issueId',e.payload->'issueId',
           'archived',e.payload->'archived','deleted',nullif(e.type='issue.deleted',false),
           'movedFrom',e.payload->'movedFrom')) AS reference
       FROM captured e WHERE e.payload ? 'projectId'
     ), routed AS (
       SELECT type,project_id,false AS departure,issue_id,item,item_index,ordinal
       FROM targets WHERE type=ANY($3::text[])
       UNION ALL
       SELECT departure.type,source_project,true,issue_id,item,item_index,ordinal
       FROM targets CROSS JOIN (VALUES ('issue.deleted'),('issue.updated')) departure(type)
       WHERE source_project IS NOT NULL
       UNION ALL
       SELECT 'bulk.completed',project_id,false,issue_id,reference,item_index,ordinal
       FROM targets WHERE issue_id IS NOT NULL
       UNION ALL
       SELECT 'bulk.completed',source_project,true,issue_id,reference,item_index,ordinal
       FROM targets WHERE source_project IS NOT NULL
       UNION ALL
       SELECT 'bulk.completed',t.project_id,false,t.root_issue_id,jsonb_build_object('issueId',t.root_issue_id),
         t.item_index,t.ordinal
       FROM targets t CROSS JOIN anchor a
       WHERE a.kind='edit' AND t.type='permissions.changed' AND t.project_id=t.root_project_id
         AND t.root_issue_id IS NOT NULL AND NOT EXISTS (
           SELECT FROM targets known WHERE known.item_index=t.item_index
             AND known.project_id=t.project_id AND known.issue_id=t.root_issue_id
         )
     ), numbered AS (
       SELECT *,CASE WHEN type='bulk.completed' THEN 0 ELSE
         (row_number() OVER (PARTITION BY type,project_id,departure ORDER BY item_index,ordinal)-1)/50 END AS batch
       FROM routed
     ), groups AS MATERIALIZED (
       SELECT type,project_id,departure,batch,jsonb_agg(item ORDER BY item_index,ordinal) AS objects,
         coalesce(array_agg(DISTINCT issue_id) FILTER (WHERE issue_id IS NOT NULL),'{}'::uuid[]) AS issues
       FROM numbered GROUP BY type,project_id,departure,batch
     ), subscribers AS MATERIALIZED (
       SELECT s.id,s.queue_generation,s.events,s.project_id
       FROM webhook_subscriptions s CROSS JOIN anchor a
       WHERE s.state='active' AND s.created_at<=a.created_at
         AND (s.oauth_grant_id IS NULL OR (${oauthWebhookLive} AND s.oauth_started_at<=a.created_at))
         AND EXISTS (SELECT FROM groups g WHERE (s.project_id IS NULL OR s.project_id=g.project_id) AND g.type=ANY(s.events))
       ORDER BY s.id FOR UPDATE OF s
     ), enrolled AS (
       INSERT INTO webhook_delivery_dedup(subscription_id,event_id)
       SELECT s.id,a.id FROM subscribers s CROSS JOIN anchor a
       ON CONFLICT DO NOTHING RETURNING subscription_id
     )
     INSERT INTO webhook_deliveries(subscription_id,event_id,event_type,event_at,project_id,actor_id,targets,issue_ids,queue_generation)
     SELECT s.id,md5(concat_ws(':',a.id,g.project_id,g.type,g.departure,g.batch))::uuid,g.type,a.created_at,
       g.project_id,a.actor_id,g.objects,g.issues,s.queue_generation
     FROM enrolled d JOIN subscribers s ON s.id=d.subscription_id CROSS JOIN anchor a
     JOIN groups g ON (s.project_id IS NULL OR s.project_id=g.project_id) AND g.type=ANY(s.events)
     ORDER BY s.id,g.project_id,g.type,g.departure,g.batch
     ON CONFLICT (subscription_id,event_id) WHERE replay_of IS NULL DO NOTHING`,
    [event.id,event.payload.taskId,webhookEventSchema.options],
  );
  return rowCount;
}
import {oauthWebhookLive} from './oauth-lease';
