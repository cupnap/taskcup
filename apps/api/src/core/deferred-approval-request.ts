import type {DeliveredEvent} from '@taskcup/shared';
import type {PoolClient} from 'pg';

type Connection = Pick<PoolClient,'query'>;
type Channel = 'notification' | 'mail' | 'automation';
export type ApprovalRequestAnchor = {
  event: Extract<DeliveredEvent,{type:'workflow.approval.required'}>;
  sourceId: string;
  writerXid?: string | null;
  capture?: {taskId: string; writerXid: string | null; itemIndex: number; ordinal: string};
};

// The read lock orders deferral with the commit that marks the roster ready.
// Keep the original event, including its bulk projection and receipt ID.
export async function deferApprovalRequests(client: Connection, channel: Channel, anchors: readonly ApprovalRequestAnchor[]) {
  if (!anchors.length) return new Set<string>();
  const {rows} = await client.query<{eventId:string}>(`WITH requests AS (
    SELECT * FROM jsonb_to_recordset($2::jsonb) a(id uuid,xid xid8,"sourceId" uuid,anchor jsonb)
  ), waiting AS (
    SELECT r.id,a.anchor FROM requests a JOIN workflow_approval_rounds r ON r.id=a.id
    WHERE r.roster_building AND r.initial_roster_xid=coalesce(a.xid,
      (SELECT writer_xid FROM outbox_events WHERE id=a."sourceId"))
    ORDER BY r.id FOR SHARE OF r
  )
  INSERT INTO workflow_deferred_approval_requests(round_id,channel,anchor)
  SELECT id,$1,anchor FROM waiting
  ON CONFLICT (round_id,channel) DO UPDATE SET anchor=excluded.anchor
  RETURNING anchor#>>'{event,id}' AS "eventId"`,
  [channel,JSON.stringify(anchors.map(anchor=>({
    id:anchor.event.payload.approvalId,sourceId:anchor.sourceId,
    xid:anchor.writerXid ?? anchor.capture?.writerXid ?? null,anchor,
  })))]);
  return new Set(rows.map(({eventId})=>eventId));
}

export async function deferApprovalRequest(client: Connection, channel: Channel, anchor: ApprovalRequestAnchor) {
  return (await deferApprovalRequests(client,channel,[anchor])).has(anchor.event.id);
}

export async function resumeApprovalRequest(client: Connection, channel: Channel, approvalId: string) {
  const {rows:[row]} = await client.query<{anchor:ApprovalRequestAnchor}>(`
    SELECT anchor FROM workflow_deferred_approval_requests WHERE round_id=$1 AND channel=$2`,[approvalId,channel]);
  return row?.anchor;
}

export async function acknowledgeApprovalRequest(client: Connection, channel: Channel, approvalId: string) {
  await client.query('DELETE FROM workflow_deferred_approval_requests WHERE round_id=$1 AND channel=$2',[approvalId,channel]);
}
