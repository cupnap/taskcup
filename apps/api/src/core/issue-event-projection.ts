import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Actor, DeliveredEvent, DomainEvent} from '@taskcup/shared';
import type {AccessService} from './access';

type BulkCreation = Extract<DeliveredEvent,{type:'issue-ops.bulk.created' | 'rest.bulk.created'}>;
type IssueCreation = Extract<DeliveredEvent,{type:'issue.created'}>;
type BulkRank = Extract<DeliveredEvent,{type:'rest.rank.changed'}>;

type ApprovalRequest = Extract<DeliveredEvent,{type:'workflow.approval.required'}>;
export type BulkCompletion = Extract<DeliveredEvent,{type:'bulk.completed'}>;
export type MovedFrom = NonNullable<Extract<DeliveredEvent,{type:'issue.updated'}>['payload']['movedFrom']>;

function derivedEventId(source: string, key: string) {
  const hex = createHash('sha256').update(source).update(key).digest('hex');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20,32)].join('-');
}

export function bulkIssueCreations(event: BulkCreation): IssueCreation[] {
  const {actorId,issueIds,mentions} = event.payload;
  return issueIds.map(issueId => {
    const projectId = event.type === 'rest.bulk.created' ? event.payload.issueProjects[issueId]! : event.payload.projectId;
    return {id:derivedEventId(event.id,issueId),type:'issue.created',payload:{projectId,actorId,issueId,mentionIds:mentions?.[issueId]}};
  });
}

export async function cascadeIssueDeletions(client: Pick<PoolClient,'query'>, event: Extract<DeliveredEvent,{type:'issue.deleted'}>) {
  const {issueId,projectId} = event.payload;
  const {rows} = await client.query<{id:string}>(`
    SELECT i.id FROM issues parent JOIN issues i ON i.id=parent.id OR i.trash_root=parent.id
    WHERE parent.id=$1 AND parent.project_id=$2 AND parent.deleted_at IS NOT NULL
      AND (parent.trash_root IS NULL OR parent.trash_root=parent.id)
      AND i.project_id=$2 AND i.deleted_at=parent.deleted_at
    ORDER BY (i.id<>parent.id),i.id`,[issueId,projectId]);
  return rows.map(({id}) => id === issueId ? event : {
    ...event, id:derivedEventId(event.id,id),payload:{...event.payload,issueId:id},
  });
}

export function bulkRankUpdates(event: BulkRank): Extract<DeliveredEvent,{type:'issue.updated'}>[] {
  const {projectId,actorId,issueIds} = event.payload;
  return issueIds.map(issueId => ({
    id:derivedEventId(event.id,issueId),type:'issue.updated',payload:{projectId,actorId,issueId,fields:['rank']},
  }));
}

export function rankRebalances(event: BulkRank): Extract<DeliveredEvent,{type:'board.rank.rebalanced'}>[] {
  const {projectId,rebalancedIssueIds} = event.payload;
  return rebalancedIssueIds.map(issueId => ({
    id:derivedEventId(event.id,issueId),type:'board.rank.rebalanced',payload:{projectId,issueId},
  }));
}

export function bulkIssueApprovalRequests(event: BulkCreation): ApprovalRequest[] {
  if (event.type !== 'issue-ops.bulk.created') return [];
  const {projectId,actorId,issueIds,approvals} = event.payload;
  return issueIds.flatMap(issueId => {
    const approvalId = approvals?.[issueId];
    return approvalId ? [{
      id: derivedEventId(event.id, issueId + 'workflow.approval.required'),
      type: 'workflow.approval.required',
      payload: {projectId,actorId,issueId,approvalId},
    }] : [];
  });
}

export async function bulkTaskEvents(client: Pick<PoolClient,'query'>, event: BulkCompletion, types?: readonly DomainEvent['type'][]) {
  const {rows} = await client.query<{event:DomainEvent; writerXid:string|null; item_index:number; ordinal:string}>(
    `SELECT projected.event,b.writer_xid::text AS "writerXid",b.item_index,projected.ordinal
     FROM bulk_task_items b CROSS JOIN LATERAL jsonb_array_elements(b.events) WITH ORDINALITY projected(event,ordinal)
     WHERE b.task_id=$1 AND ($2::text[] IS NULL OR projected.event->>'type'=ANY($2))
     ORDER BY b.item_index,projected.ordinal`, [event.payload.taskId,types ?? null],
  );
  return rows.map(row => ({
    event:{...row.event,id:derivedEventId(event.id,`${row.item_index}:${row.ordinal}`)},
    writerXid:row.writerXid,itemIndex:row.item_index,ordinal:row.ordinal,
  }));
}

// The old location is only readable when its saved security and the current
// grants still permit it, and the work item has not disappeared.
export function visibleMoveSources(access: AccessService, readers: readonly Actor[], targets: string,
  bind: (value: unknown) => string, project?: string) {
  const permissions = readers.map(actor => access.issueSnapshotVisibility(actor, bind)).join(' AND ');
  return `SELECT i.id,i.key,i.project_id,target.item,target.ordinality
    FROM jsonb_array_elements(${targets}) WITH ORDINALITY target(item,ordinality)
    CROSS JOIN LATERAL (
      SELECT (target.item->>'issueId')::uuid AS id, target.item#>>'{movedFrom,key}' AS key,
        (target.item#>>'{movedFrom,projectId}')::uuid AS project_id,
        (target.item#>>'{movedFrom,securityLevelId}')::uuid AS security_level_id,
        (target.item#>>'{movedFrom,authorId}')::uuid AS author_id,
        (target.item#>>'{movedFrom,assigneeId}')::uuid AS assignee_id
      WHERE target.item ? 'movedFrom'
    ) i JOIN issues live ON live.id=i.id AND live.deleted_at IS NULL
    WHERE (${permissions})${project ? ' AND i.project_id=' + project : ''}`;
}
