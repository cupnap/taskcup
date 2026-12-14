import type {WorkflowScheme} from '@taskcup/shared';
import type {AccessService, Transaction} from '../../core';
import type {IssueConnection} from '../issues';
import type {ApprovalReplacement} from './approval-batch';
import {approvalCandidates, approvalCandidatesBatch} from './approval-sources';
import {eligibleApprovers, finishApprovalRosters, parkApprovalRounds} from './approval-storage';
import {selectWorkflow} from './policy';

const rosterBudget = {minimum: 50, maximum: 16_000, fastMs: 750} as const;
type RosterQueue = 'workflow_approval_publications' | 'shared_workflow_migrations';
export type RosterCursor = {round: string; after: string};
export type PublishedApprovals = {live: WorkflowScheme; version: number; revisions: Record<string, number>};
export const approvalRevisionKey = (typeId: string, statusId: string) => typeId + '/' + statusId;

export async function saveRosterProgress(client: IssueConnection, table: RosterQueue, jobId: string,
  cursor: RosterCursor | null, spentMs: number) {
  await client.query(`UPDATE ${table} SET roster_round=$2,roster_after=$3,
    roster_budget=CASE WHEN $4::float8<$5 THEN least(roster_ceiling*5/4,$6,roster_budget*2) ELSE roster_budget END,
    roster_ceiling=CASE WHEN $4::float8<$5 THEN least($6,roster_ceiling*5/4) ELSE roster_ceiling END
    WHERE id=$1`,[jobId,cursor?.round ?? null,cursor?.after ?? null,spentMs,rosterBudget.fastMs,rosterBudget.maximum]);
}

export async function reduceRosterBudget(client: IssueConnection, table: RosterQueue, jobId: string) {
  await client.query(`UPDATE ${table}
    SET ready_at=CASE WHEN roster_budget>$2 THEN clock_timestamp() ELSE ready_at END,
      roster_budget=greatest($2,roster_budget/2),roster_ceiling=greatest($2,roster_budget/2)
    WHERE id=$1`,[jobId,rosterBudget.minimum]);
}

// Takes work items in cursor order until their rosters fill the budget. A roster
// larger than the whole budget is stored in parts, starting with this portion.
export async function planRosterPortion(client: Transaction['client'], access: AccessService, order: readonly string[],
  affected: ReadonlyMap<string, ApprovalReplacement>, budget: number) {
  const replacing = [...affected.values()].flatMap(item => item.step ? [{issue: item.issue, step: item.step}] : []);
  const candidates = await approvalCandidatesBatch(client,access,replacing,budget);
  const replacements: ApprovalReplacement[] = [];
  let used = 0;
  for (const [index, id] of order.entries()) {
    const item = affected.get(id);
    if (!item) continue;
    const roster = candidates.get(id);
    if (item.step && !roster) return {processed:index,replacements};
    const cost = Math.max(roster?.userIds.length ?? 0, 1);
    if (used && used + cost > budget) return {processed: index, replacements};
    if (roster && cost > budget) {
      const userIds = [...roster.userIds].sort().slice(0, budget);
      replacements.push({...item, candidates: {...roster, userIds}, partial:true});
      return {processed: index + 1, replacements, partial: {issueId: id, after: userIds.at(-1)!}};
    }
    replacements.push(roster ? {...item, candidates: roster} : item);
    used += cost;
  }
  return {processed: order.length, replacements};
}

// Stores the next part of a roster that did not fit one portion. Returns the
// cursor for the following part, or null once the roster is complete or the
// round no longer belongs to the published configuration.
export async function continueApprovalRoster(tx: Transaction, access: AccessService, projectId: string,
  state: PublishedApprovals, cursor: RosterCursor, budget: number): Promise<RosterCursor | null> {
  const {client} = tx;
  const {rows: [locked]} = await client.query<{issueId: string; typeId: string; statusId: string}>(`
    SELECT i.id AS "issueId",i.type_id AS "typeId",i.status_id AS "statusId"
    FROM workflow_approval_rounds r CROSS JOIN LATERAL (
      SELECT id,type_id,status_id FROM issues WHERE id=r.issue_id AND project_id=$2
        AND deleted_at IS NULL AND archived_at IS NULL FOR NO KEY UPDATE
    ) i
    WHERE r.id=$1 AND r.project_id=$2 AND r.state='pending'`, [cursor.round, projectId]);
  if (!locked) return null;
  // A roster edit or a vote can commit while the issue lock is pending.
  const {rows: [round]} = await client.query<{workflowId: string; roundStatus: string; configurationVersion: number;
    excluded: string[]; building: boolean | null; exceeded: boolean}>(`
    SELECT workflow_id AS "workflowId",status_id AS "roundStatus",configuration_version AS "configurationVersion",
      manually_excluded_group_users AS excluded,roster_building AS building,approver_limit_exceeded AS exceeded
    FROM workflow_approval_rounds WHERE id=$1 AND project_id=$2 AND state='pending'`, [cursor.round, projectId]);
  if (!round || round.exceeded || round.building === false) return null;
  const flow = selectWorkflow(state.live, locked.typeId);
  const step = flow.approvals?.find(candidate => candidate.statusId === locked.statusId);
  if (!step || flow.id !== round.workflowId || round.roundStatus !== locked.statusId ||
      round.configurationVersion < (state.revisions[approvalRevisionKey(locked.typeId, locked.statusId)] ?? 0)) return null;
  const issue = {id: locked.issueId, projectId, statusId: locked.statusId};
  const roster = await approvalCandidates(client,access,issue,step,round.excluded);
  if (roster.exceeded) {
    await parkApprovalRounds(client,[cursor.round]);
    return null;
  }
  const remaining = roster.userIds.filter(id => id>cursor.after).sort().slice(0,budget+1);
  if (!remaining.length) {
    if (round.building) await finishApprovalRosters(tx,[cursor.round]);
    return null;
  }
  const part = remaining.slice(0, budget);
  const readers = roster.checked ? part : await eligibleApprovers(client,access,issue,part,roster.groupIds.length>0);
  const {rows: [written]} = await client.query<{added: string[]}>(`
    WITH added AS (
      INSERT INTO workflow_approval_people AS person(round_id,user_id) SELECT $1,id FROM unnest($2::uuid[]) id
      ON CONFLICT (round_id,user_id) DO UPDATE SET removed_at=NULL,added_xid=excluded.added_xid
      WHERE person.removed_at IS NOT NULL AND person.decision IS NOT NULL
      RETURNING user_id,decision
    ), projected AS (
      UPDATE workflow_approval_search s SET approver_ids=ARRAY(
        SELECT id FROM unnest(s.approver_ids) id UNION SELECT user_id FROM added ORDER BY 1
      ) WHERE s.round_id=$1 AND EXISTS (SELECT FROM added)
    )
    SELECT coalesce(array_agg(user_id ORDER BY user_id) FILTER (WHERE decision IS NULL),'{}') AS added FROM added`,
  [cursor.round, readers]);
  // Only legacy fills may belong to a bulk task that suppressed notices.
  const quiet = round.building === null && !!written!.added.length && (await client.query(`
    SELECT 1 FROM bulk_task_items i JOIN bulk_tasks t ON t.id=i.task_id
    WHERE i.issue_id=$1 AND NOT t.notify
      AND i.events @> jsonb_build_array(jsonb_build_object('type','workflow.approval.required',
        'payload',jsonb_build_object('approvalId',$2::text))) LIMIT 1`,[issue.id,cursor.round])).rowCount;
  if (written!.added.length && !quiet) {
    const {enqueueMailNoticeBatch} = await import('../mail');
    await enqueueMailNoticeBatch(client, 'workflow.approval.required', [{reference: cursor.round, userIds: written!.added}]);
  }
  if (round.building && remaining.length <= budget) await finishApprovalRosters(tx,[cursor.round]);
  return remaining.length > budget ? {round: cursor.round, after: part.at(-1)!} : null;
}
