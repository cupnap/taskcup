import type {Page, WorkflowApprovalParticipant, WorkflowApprovalStep} from '@taskcup/shared';
import type {AccessService, Database} from '../../core';
import {queryPage, readPageCursor, signPageCursor} from '../../core/pagination';
import type {IssueConnection} from '../issues';
import {approvalReadBatchSize, approvalReaders} from './approval-readers';
import {approvalExclusions, approvalGroupMembersByGroup, approvalGroupWindow} from './approval-sources';
import type {ApprovalIssue, ApprovalRoundRow} from './approval-storage';

type Person = Omit<WorkflowApprovalParticipant, 'decidedAt'> & {decidedAt: Date | null};
type PageRequest = {limit: number; cursor?: string};
export const approvalParticipantLimit = 100;
const byPerson = {keys: [], id: {column: 'id'}} as const;
const participantContext = (issue: string, round: string) => ['approval-participants',issue,round].join('/');
const format = ({decidedAt, ...person}: Person): WorkflowApprovalParticipant => ({
  ...person, decidedAt: decidedAt?.toISOString() ?? null,
});
const byName = (a: Person, b: Person) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id);

export async function storedApprovalPreviews(db: Database, client: IssueConnection, rounds: ApprovalRoundRow[]) {
  const result = new Map<string, Page<WorkflowApprovalParticipant>>();
  if (!rounds.length) return result;
  const {rows} = await client.query<Person & {roundId: string}>(`
    SELECT page.round_id AS "roundId",u.id,u.name,p.decision,p.decided_at AS "decidedAt"
    FROM unnest($1::uuid[]) page(round_id) CROSS JOIN LATERAL (
      SELECT user_id,decision,decided_at FROM workflow_approval_people
      WHERE round_id=page.round_id AND removed_at IS NULL ORDER BY user_id LIMIT $2
    ) p CROSS JOIN LATERAL (SELECT id,name FROM users WHERE id=p.user_id LIMIT 1) u
    ORDER BY page.round_id,p.user_id`, [rounds.map(row => row.id), approvalParticipantLimit + 1]);
  const grouped = new Map<string, Person[]>();
  for (const {roundId, ...person} of rows) {
    const roster = grouped.get(roundId) ?? [];
    roster.push(person);
    grouped.set(roundId,roster);
  }
  for (const round of rounds) {
    const roster = grouped.get(round.id) ?? [];
    const page = roster.slice(0,approvalParticipantLimit);
    const nextCursor = roster.length > approvalParticipantLimit
      ? await signPageCursor<Person>(db,participantContext(round.issueId,round.id),byPerson,[page.at(-1)!.id],client) : null;
    result.set(round.id,{items:page.sort(byName).map(format),nextCursor});
  }
  return result;
}

export async function storedApprovalParticipants(db: Database, client: IssueConnection, round: ApprovalRoundRow, page: PageRequest) {
  const result = await queryPage<Person>(db, {
    sql: `SELECT p.user_id AS id,p.user_id,p.decision,p.decided_at AS "decidedAt" FROM workflow_approval_people p
      WHERE p.round_id=$1 AND p.removed_at IS NULL`,
    expand: 'SELECT q.id,u.name,q.decision,q."decidedAt" FROM users u WHERE u.id=q.user_id',
    values: [round.id], tupleCursor:true, cursorContext:participantContext(round.issueId,round.id),
  },page,byPerson,client);
  return {...result,items:result.items.sort(byName).map(format)};
}

export async function storedApprovalHasMoreReaders(client: IssueConnection, access: AccessService,
  round: ApprovalRoundRow, after: string, needed: number) {
  while (needed > 0) {
    const {rows} = await client.query<{id: string}>(`
      SELECT user_id AS id FROM workflow_approval_people
      WHERE round_id=$1 AND removed_at IS NULL AND user_id>$2 ORDER BY user_id LIMIT $3`,
    [round.id,after,approvalReadBatchSize]);
    if (rows.length < needed) return false;
    const readers = await approvalReaders(client,access,round.projectId,[{id:round.issueId,userIds:rows.map(({id}) => id)}]);
    needed -= readers.get(round.issueId)?.size ?? 0;
    if (rows.length < approvalReadBatchSize) return needed <= 0;
    after = rows.at(-1)!.id;
  }
  return true;
}

export async function storedApprovalProgress(client: IssueConnection, actorId: string,
  active: {round: ApprovalRoundRow; paged: boolean}[]) {
  type Progress = {id: string; canVote: boolean; approvedCount: number | null; groupShortfall: boolean};
  const result = new Map<string, Progress>();
  if (!active.length) return result;
  const {rows} = await client.query<Progress>(`
    SELECT r.id,
      EXISTS (SELECT FROM workflow_approval_people p WHERE p.round_id=r.id AND p.user_id=$2
        AND p.removed_at IS NULL AND p.decision IS NULL) AS "canVote",
      CASE WHEN r.paged AND r.required IS NOT NULL AND cardinality(r.groups)=0 THEN (
        SELECT count(*)::int FROM workflow_approval_people p
        WHERE p.round_id=r.id AND p.removed_at IS NULL AND p.decision='approve'
      ) END AS "approvedCount",
      r.required IS NOT NULL AND EXISTS (
        SELECT FROM unnest(r.groups) g(id) WHERE (
          SELECT count(*) FROM (
            SELECT 1 FROM permission_effective_group_members m WHERE m.group_id=g.id
              AND EXISTS (SELECT FROM workflow_approval_people p
                WHERE p.round_id=r.id AND p.user_id=m.user_id AND p.removed_at IS NULL)
            LIMIT r.required
          ) matches
        ) < r.required
      ) AS "groupShortfall"
    FROM jsonb_to_recordset($1::jsonb) r(id uuid,groups uuid[],required int,paged boolean)`, [
    JSON.stringify(active.map(({round,paged}) => ({id:round.id,groups:round.groupIds,required:round.requiredApprovals,paged}))),actorId,
  ]);
  for (const row of rows) result.set(row.id,row);
  return result;
}

export async function selectedApprovalParticipants(db: Database, client: IssueConnection, round: ApprovalRoundRow,
  selected: string[], limit: number) {
  const shown = selected.slice(0,limit);
  const {rows: people} = shown.length ? await client.query<Person>(`
    SELECT u.id,u.name,p.decision,p.decided_at AS "decidedAt"
    FROM unnest($1::uuid[]) selected(id)
    CROSS JOIN LATERAL (SELECT id,name FROM users WHERE id=selected.id LIMIT 1) u
    LEFT JOIN LATERAL (
      SELECT decision,decided_at FROM workflow_approval_people WHERE user_id=u.id AND round_id=$2 LIMIT 1
    ) p ON true`,
  [shown,round.id]) : {rows: []};
  const nextCursor = selected.length > limit
    ? await signPageCursor<Person>(db,participantContext(round.issueId,round.id),byPerson,[shown.at(-1)!],client) : null;
  return {items:people.sort(byName).map(format),nextCursor};
}

export async function selectedApprovalParticipantPage(db: Database, client: IssueConnection, round: ApprovalRoundRow,
  people: string[], page: PageRequest) {
  const context = participantContext(round.issueId,round.id);
  const after = page.cursor ? (await readPageCursor<Person>(db,context,byPerson,page.cursor,client))[0] : null;
  return selectedApprovalParticipants(db,client,round,after ? people.filter(id => id>after) : people,page.limit);
}

export async function liveGroupApprovalParticipants(db: Database, client: IssueConnection, access: AccessService,
  issue: ApprovalIssue, round: ApprovalRoundRow, step: WorkflowApprovalStep, page: PageRequest, actorId?: string) {
  const context = participantContext(issue.id,round.id);
  const boundary = page.cursor ? (await readPageCursor<Person>(db,context,byPerson,page.cursor,client))[0] : null;
  const {exclusions: excluded} = await approvalExclusions(client, issue,step);
  for (const id of round.manuallyExcludedGroupUsers) excluded.add(id);
  const eligible = new Set<string>();
  const checked = new Set<string>();
  const check = async (ids: string[]) => {
    if (!ids.length) return;
    const readers = await approvalReaders(client,access,issue.projectId,[{id:issue.id,userIds:ids,requireVote:true}]);
    for (const id of readers.get(issue.id) ?? []) eligible.add(id);
    for (const id of ids) checked.add(id);
  };
  const visible: string[] = [];
  let after = boundary;
  let window = page.limit + 1;
  let exhausted = false;
  while (visible.length <= page.limit) {
    const ids = await approvalGroupWindow(client,round.groupIds,[...excluded],window,after);
    await check(ids);
    visible.push(...ids.filter(id => eligible.has(id)));
    if (ids.length < window) {
      exhausted = true;
      break;
    }
    after = ids.at(-1)!;
    window = approvalReadBatchSize;
  }
  const sample = visible.slice(0,page.limit + 1);
  if (actorId && !excluded.has(actorId) && !sample.includes(actorId)) sample.push(actorId);
  const memberships = actorId ? await approvalGroupMembersByGroup(client,round.groupIds,sample) : undefined;
  if (actorId && !checked.has(actorId) && [...(memberships?.values() ?? [])].some(group => group.has(actorId))) await check([actorId]);
  // The outcome flags use the live roster even when the actor or a group
  // needed for quorum is outside the visible participant window.
  let needsPeople = false;
  const required = round.requiredApprovals ?? 1;
  const short = round.requiredApprovals ? round.groupIds.filter(group =>
    [...(memberships?.get(group) ?? [])].filter(id => eligible.has(id)).length < required)
    : eligible.size ? [] : round.groupIds;
  if (actorId && exhausted && visible.length <= page.limit) {
    needsPeople = short.length > 0;
  } else if (actorId && short.length) {
    const enough = async (people: Set<string>, required: number) => {
      let found = 0;
      let batch: string[] = [];
      for (const id of people) {
        if (excluded.has(id)) continue;
        if (eligible.has(id)) found++;
        if (!checked.has(id)) batch.push(id);
        if (found >= required) return true;
        if (batch.length < approvalReadBatchSize) continue;
        await check(batch);
        found += batch.filter(id => eligible.has(id)).length;
        if (found >= required) return true;
        batch = [];
      }
      if (found + batch.length < required) return false;
      await check(batch);
      return found + batch.filter(id => eligible.has(id)).length >= required;
    };
    const groups = await approvalGroupMembersByGroup(client,short);
    if (round.requiredApprovals) {
      for (const group of short) {
        if (await enough(groups.get(group) ?? new Set(),required)) continue;
        needsPeople = true;
        break;
      }
    } else {
      needsPeople = !await enough(new Set([...groups.values()].flatMap(group => [...group])),1);
    }
  }
  const canVote = Boolean(actorId && eligible.has(actorId)) && !(await client.query(
    'SELECT 1 FROM workflow_approval_people WHERE round_id=$1 AND user_id=$2 AND decision IS NOT NULL',
    [round.id,actorId],
  )).rowCount;
  return {...await selectedApprovalParticipants(db,client,round,visible,page.limit),needsPeople,canVote};
}
