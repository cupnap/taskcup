import type {PoolClient} from 'pg';

type ChangeRef={id:string;field:string;previous:string;next:string};
export type CapturedChange={taskId:string;writerXid:string|null;itemIndex:number;ordinal:string};

// Outbox positions and issue-history timestamps preserve the writer's order. Two updates to the
// same issue in one transaction have one XID but separate changes for each emitted field.
export async function eventChanges(client:PoolClient,xid:string,position:string,source:{subject:{issueId:string|null;initiatorId:string|null};fields:string[]},capture?:CapturedChange) {
  if (!source.fields.length) return [];
  const {issueId,initiatorId}=source.subject;
  const emitted = capture
    ? `SELECT p.event->>'type' AS type,p.event->'payload' AS payload
       FROM bulk_task_items i CROSS JOIN LATERAL jsonb_array_elements(i.events) WITH ORDINALITY p(event,ordinal)
       WHERE i.writer_xid=$1 AND i.task_id=$5 AND (i.item_index,p.ordinal)<=($6::int,$7::bigint)`
    : 'SELECT type,payload FROM outbox_events WHERE writer_xid=$1 AND position<=$5';
  const {rows}=await client.query<ChangeRef>(`WITH emitted AS (${emitted}), ordinals AS (
      SELECT f.field,count(*) AS n FROM emitted e CROSS JOIN LATERAL jsonb_array_elements_text(
         CASE WHEN e.type='rest.rank.changed' THEN '["rank"]'::jsonb ELSE e.payload->'fields' END
       ) f(field)
      WHERE (e.type='issue.updated' AND e.payload->>'issueId'=$2
         OR e.type='rest.rank.changed' AND (e.payload->'issueIds') ? $2)
        AND e.payload->>'actorId'=$3 AND f.field=ANY($4) GROUP BY f.field
    ), history AS (
      SELECT id,field,row_number() OVER(PARTITION BY field ORDER BY created_at,id) AS n,
        CASE WHEN field='statusId' THEN old_value #>> '{}' END AS previous,
        CASE WHEN field='statusId' THEN new_value #>> '{}' END AS next
      FROM issue_history WHERE writer_xid=$1 AND issue_id=$2::text::uuid AND actor_id=$3::text::uuid AND field=ANY($4)
    ) SELECT h.id,h.field,h.previous,h.next FROM history h JOIN ordinals o USING(field,n)`,
  [xid,issueId,initiatorId,source.fields,...(capture ? [capture.taskId,capture.itemIndex,capture.ordinal] : [position])]);
  return rows;
}
