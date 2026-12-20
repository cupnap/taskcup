import {maxApprovalPeople, type WorkflowScheme} from '@taskcup/shared';
import type {AccessService, Transaction} from '../../core';
import {trackPermissionGroups, trackPermissionPeople} from '../../core/permission-reads';
import {approvalIssueReaders} from './approval-readers';
import {approvalExclusionsBatch, approvalGroupKey, approvalGroupMembersByGroup, approvalGroupRosters,
  approvalVotersInGroup} from './approval-sources';
import {finishApprovalRosters, parkApprovalRounds, roundColumns, writeApprovalRosters, type ApprovalRoundRow,
  type RosterChange} from './approval-storage';
import type {WorkflowApprovals} from './approvals';
import {selectWorkflow} from './policy';

type SelectedIssue = {issueId: string; typeId: string | null};
type Decision = {id: string; decision: 'approve' | 'decline' | null; active: boolean};
type Reference = ApprovalRoundRow & {typeId: string; storedPeople: number};
type Live = {live: WorkflowScheme; revisions: Record<string, number>; budget: number};
const readerBudget = 8_000;
const readerWindow = 1_000;

export async function reconcileApprovalBatch(tx: Transaction, access: AccessService, approvals: WorkflowApprovals,
  projectId: string, cursor: string | null, size: number) {
  const {client} = tx;
  const {rows: [workflow]} = await client.query<Live>(
    `SELECT w.live,w.approval_revisions AS revisions,j.round_budget AS budget
    FROM workflow_schemes w JOIN workflow_approval_reconciliations j ON j.id=w.project_id
    WHERE w.project_id=$1 FOR SHARE OF w`, [projectId]);
  if (!workflow) return [];
  // When one large round times out, reducing the number of rounds alone
  // cannot help. Also shrink each permission query on the next attempt.
  const readersPerQuery = Math.max(500,Math.floor(readerWindow * Math.min(size,workflow.budget)/size));
  size = Math.min(size,workflow.budget);
  // The pending index orders the keyset. Stale project cardinalities otherwise
  // make a bitmap heap scan plus a sort of all pending rounds look cheaper.
  await client.query('SET LOCAL enable_sort=off');
  const {rows: selected} = await client.query<SelectedIssue>(`
    WITH selected AS MATERIALIZED (
      SELECT issue_id FROM workflow_approval_rounds WHERE project_id=$1 AND state='pending'
        ${cursor ? 'AND issue_id>$3' : ''} ORDER BY issue_id LIMIT $2
    )
    SELECT s.issue_id AS "issueId",i.type_id AS "typeId"
    FROM selected s LEFT JOIN LATERAL (
      SELECT i.type_id,i.project_id,i.deleted_at,i.archived_at FROM issues i
      WHERE i.id=s.issue_id LIMIT 1 FOR NO KEY UPDATE OF i
    ) i ON i.project_id=$1 AND i.deleted_at IS NULL AND i.archived_at IS NULL
    ORDER BY s.issue_id`, [projectId, size, ...(cursor ? [cursor] : [])]);
  await client.query('RESET enable_sort');
  const ids = selected.map(row => row.issueId);
  const issueIds = selected.flatMap(row => row.typeId ? [row.issueId] : []);
  if (!issueIds.length) return ids;

  // A concurrent vote may have completed while the batch was waiting on an
  // issue lock. Fetch the pending round and its decisions in a new snapshot.
  const {rows} = await client.query<Reference>(`
    SELECT r.*,i.type_id AS "typeId",coalesce((
      SELECT cardinality(s.approver_ids) FROM workflow_approval_search s WHERE s.round_id=r.id
    ),0) AS "storedPeople"
    FROM unnest($2::uuid[]) selected(issue_id)
    CROSS JOIN LATERAL (
      SELECT i.id,i.type_id,i.status_id FROM issues i WHERE i.id=selected.issue_id LIMIT 1
    ) i
    CROSS JOIN LATERAL (
      SELECT ${roundColumns},'' AS key,'' AS title FROM workflow_approval_rounds r
      WHERE r.issue_id=i.id AND r.project_id=$1 AND r.status_id=i.status_id AND r.state='pending' LIMIT 1
    ) r
    ORDER BY selected.issue_id`, [projectId, issueIds]);
  const candidates = rows.flatMap(round => {
    const flow = selectWorkflow(workflow.live, round.typeId);
    const step = flow.approvals?.find(candidate => candidate.statusId === round.statusId);
    const revision = workflow.revisions[round.typeId + '/' + round.statusId] ?? 0;
    return step && flow.id === round.workflowId && round.configurationVersion >= revision
      ? [{round, step, issue: {id: round.issueId, projectId, statusId: round.statusId}}] : [];
  });
  await annulDepartedQueuedVotes(client,candidates.flatMap(({round}) =>
    (round.initialRoster || round.refreshPending) && round.groupIds.length ? [round] : []));
  const ready = candidates.filter(({round})=>!round.initialRoster && !round.refreshPending);
  const groupSources = await approvalGroupRosters(client,ready.map(({round}) => round.groupIds));
  const portion = [];
  let cost = 0;
  let unprocessed: string | undefined;
  for (const candidate of ready) {
    const {round} = candidate;
    const source = groupSources.get(approvalGroupKey(round.groupIds)) ?? [];
    const weight = Math.max(source.length, round.storedPeople, 1);
    // At least one round must make progress. Its decisions and the roster
    // change are committed together, so quorum is evaluated on one roster.
    if (cost && cost + weight > readerBudget) {
      unprocessed = round.issueId;
      break;
    }
    cost += weight;
    portion.push({...candidate, source});
  }
  const scanned = unprocessed ? ids.slice(0,ids.indexOf(unprocessed)) : ids;
  const result = {ids:scanned, processed:scanned.length, hasMore:scanned.length < ids.length || ids.length === size};
  const excluded = await approvalExclusionsBatch(client, portion);
  const rounds = [];
  const exceeded: string[] = [];
  const groupReaders = new Map<string, Set<string>>();
  for (const candidate of portion) {
    const {round,issue,source} = candidate;
    if (excluded.get(issue.id)?.unknown) continue;
    if (source.length > maxApprovalPeople) {
      const omitted = new Set([...(excluded.get(issue.id)?.exclusions ?? []), ...round.manuallyExcludedGroupUsers]);
      const voters = (await approvalVotersInGroup(client,access,round.groupIds,source,[{issue,excluded:omitted}],
        readersPerQuery)).get(issue.id)!;
      if (voters.length > maxApprovalPeople) {
        exceeded.push(round.id);
        continue;
      }
      groupReaders.set(issue.id,new Set(voters));
    }
    rounds.push(candidate);
  }
  await parkApprovalRounds(client,exceeded);
  if (!rounds.length) return result;
  const recovered = rounds.flatMap(({round}) => round.approverLimitExceeded ? [round.id] : []);
  if (recovered.length) await client.query(`UPDATE workflow_approval_rounds SET approver_limit_exceeded=false,version=version+1
    WHERE id=ANY($1::uuid[])`,[recovered]);

  const {rows: rosters} = await client.query<{roundId: string; people: Decision[]}>(`
    SELECT selected.id AS "roundId",coalesce(roster.people,'[]') AS people
    FROM unnest($1::uuid[]) selected(id) CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('id',p.user_id,'decision',p.decision,
          'active',p.removed_at IS NULL) ORDER BY p.decided_at DESC NULLS LAST,p.user_id) AS people
      FROM workflow_approval_people p WHERE p.round_id=selected.id AND (p.removed_at IS NULL OR p.decision IS NOT NULL)
    ) roster`, [rounds.map(({round}) => round.id)]);
  const peopleByRound = new Map(rosters.map(row => [row.roundId,row.people]));
  const targets = rounds.map(({round, issue, source}) => {
    const checked = groupReaders.get(issue.id);
    if (checked) return {issueId:issue.id,userIds:[...checked]};
    const people = round.groupIds.length ? source : peopleByRound.get(round.id)!.filter(person => person.active).map(person => person.id);
    const omitted = new Set([...(excluded.get(issue.id)?.exclusions ?? []), ...round.manuallyExcludedGroupUsers]);
    return {issueId:issue.id,userIds:people.filter(id => !omitted.has(id)),requireVote:round.groupIds.length>0};
  });
  const requested = [...new Set(targets.flatMap(target => target.userIds))];
  if (!requested.length && !rosters.some(({people}) => people.some(person => person.active))) return result;
  trackPermissionPeople(client, {projectId}, requested);
  const {rows: users} = requested.length ? await client.query<{id: string; sysadmin: boolean}>(`
    SELECT u.id,u.sysadmin FROM users u WHERE u.id=ANY($1::uuid[]) AND NOT u.service_account`, [requested])
    : {rows: []};
  const admitted = new Map(users.map(user => [user.id, user]));
  const readers = await approvalIssueReaders(client, access, projectId, targets.filter(target => !groupReaders.has(target.issueId)).map(target => ({
    ...target, userIds: target.userIds.filter(person => admitted.has(person)),
  })),readersPerQuery);
  for (const [id,voters] of groupReaders) readers.set(id,voters);
  const decisions = [...new Set(rosters.flatMap(({people}) => people.flatMap(person => person.decision ? [person.id] : [])))];
  const memberships = await approvalGroupMembersByGroup(client,[...new Set(rounds.flatMap(({round}) => round.groupIds))],decisions);

  const {changed, annulled, completion} = settleRounds(rounds, peopleByRound, readers, memberships, admitted);
  await writeApprovalRosters(tx, null, changed);
  const processedRounds = completion ? rounds.slice(0,rounds.findIndex(({round}) => round.id===completion?.round.id)+1) : rounds;
  if (processedRounds.some(({round}) => round.groupIds.length))
    await finishApprovalRosters(tx,processedRounds.map(({round}) => round.id));
  const voided = await annulDepartedVotes(tx, processedRounds.map(({round}) => round.id), annulled);
  const versions = [...new Set([...changed.map(change => change.roundId), ...voided])]
    .filter(id => id !== completion?.round.id);
  if (versions.length) await client.query('UPDATE workflow_approval_rounds SET version=version+1 WHERE id=ANY($1::uuid[])', [versions]);
  if (!completion) return result;
  await approvals.completeAutomaticOutcome(tx, completion.round, completion.voter, completion.decline);
  const processed = ids.indexOf(completion.round.issueId) + 1;
  return {ids: ids.slice(0, processed), processed, hasMore: processed < ids.length || ids.length === size};
}

type Settled = {round: Reference; issue: {id: string; projectId: string; statusId: string}};

// Decides each round of the portion in order and stops at the first one that completes.
function settleRounds(rounds: Settled[], peopleByRound: Map<string, Decision[]>, readers: Map<string, Set<string>>,
  memberships: Map<string, Set<string>>, admitted: Map<string, {id: string; sysadmin: boolean}>) {
  const changed: RosterChange[] = [];
  const annulled = new Map<string, string[]>();
  let completion: {round: Reference; voter: {id: string; sysadmin: boolean}; decline: boolean} | undefined;
  for (const {round, issue} of rounds) {
    const people = peopleByRound.get(round.id)!;
    const before = people.filter(person => person.active).map(person => person.id);
    const eligible = readers.get(issue.id) ?? new Set<string>();
    // Leaving every source group annuls a decision. A member who only lost access keeps it.
    const departed = round.groupIds.length ? people.filter(person => person.decision && !eligible.has(person.id) &&
      !round.groupIds.some(group => memberships.get(group)?.has(person.id))).map(person => person.id) : [];
    if (departed.length) annulled.set(round.id, departed);
    const prior = new Set(before);
    const removed = before.filter(id => !eligible.has(id));
    const added = [...eligible].filter(id => !prior.has(id));
    if (removed.length || added.length)
      changed.push({issue, roundId: round.id, before: before.length, roster: [...eligible].sort(), removed, added});
    if (!removed.length && !added.length && !round.groupIds.length) continue;
    const signatories = people.filter(person => eligible.has(person.id));
    const decliner = signatories.find(person => person.decision === 'decline');
    const approvals = signatories.filter(person => person.decision === 'approve');
    const required = round.requiredApprovals ?? Math.max(eligible.size, 1);
    const approve = approvals.length >= required && (!round.requiredApprovals || round.groupIds.every(group =>
      approvals.filter(person => memberships.get(group)?.has(person.id)).length >= required));
    const voter = decliner ?? (approve ? approvals[0] : undefined);
    if (!voter) continue;
    completion = {round, voter: admitted.get(voter.id)!, decline: !!decliner};
    // A real transition can run workflow validators and post-functions. Keep
    // one per portion and resume at its cursor so it cannot make the scan N+1.
    break;
  }
  return {changed, annulled, completion};
}

// Reconciliation still invalidates votes when a participant leaves during a
// queued roster write. The fill owns the roster and its history.
async function annulDepartedQueuedVotes(client: Transaction['client'], rounds: Reference[]) {
  if (!rounds.length) return;
  for (const {groupIds} of rounds) trackPermissionGroups(client, groupIds);
  await client.query(`WITH cleared AS (
    UPDATE workflow_approval_people p SET decision=NULL,decided_at=NULL
    FROM jsonb_to_recordset($1::jsonb) r(id uuid,groups uuid[])
    WHERE p.round_id=r.id AND p.round_id=ANY($2::uuid[]) AND p.decision IS NOT NULL
      AND NOT EXISTS (SELECT FROM permission_effective_groups(p.user_id) g WHERE g.group_id=ANY(r.groups))
    RETURNING p.round_id
  )
  UPDATE workflow_approval_rounds SET version=version+1 WHERE id IN (SELECT round_id FROM cleared)`,
  [JSON.stringify(rounds.map(({id,groupIds})=>({id,groups:groupIds}))),rounds.map(({id})=>id)]);
}

// Leaving every source group annuls a decision, so it does not return with the member.
async function annulDepartedVotes(tx: Transaction, roundIds: string[], annulled: Map<string, string[]>) {
  const voided = roundIds.flatMap(id => annulled.has(id) ? [{round: id, people: annulled.get(id)}] : []);
  if (voided.length) await tx.client.query(`UPDATE workflow_approval_people p SET decision=NULL,decided_at=NULL
    FROM jsonb_to_recordset($1::jsonb) v(round uuid,people uuid[])
    WHERE p.round_id=v.round AND p.round_id=ANY($2::uuid[]) AND p.user_id=ANY(v.people) AND p.decision IS NOT NULL`,
  [JSON.stringify(voided), voided.map(({round}) => round)]);
  return voided.map(({round}) => round);
}
