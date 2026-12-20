import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {maxApprovalPeople, type WorkflowApprovalStep} from '@taskcup/shared';
import {customIssueVisibility, type AccessService} from '../../core';
import {capturePermissionReads, reusePermissionReads} from '../../core/permission-reads';
import type {FoundIssue, IssueConnection} from '../issues';
import {approvalCandidates, approvalExclusions, approvalGroupQuorum, approvalRosterCandidates} from './approval-sources';
import {activeApprovalPeople, eligibleApprovers, roundColumns, type ApprovalIssue, type ApprovalRoundRow} from './approval-storage';

export type PreparedRoster = {
  round: ApprovalRoundRow; step: WorkflowApprovalStep; basis: string; people: string[]; needsApprovers: boolean;
};
type RosterIssue = Pick<FoundIssue, 'id' | 'projectId' | 'statusId' | 'typeId'>;

// Everything a roster is computed from apart from permissions, which the permission epoch covers.
// Unrelated edits such as the title leave the basis unchanged; a custom issue visibility may read any column.
async function rosterBasis(client: IssueConnection, issue: RosterIssue, step: WorkflowApprovalStep, round: ApprovalRoundRow) {
  const {rows: [row]} = await client.query(`SELECT project_id,type_id,status_id,author_id,assignee_id,security_level_id,
      deleted_at,archived_at,CASE WHEN $2 THEN xmin::text END AS version FROM issues WHERE id=$1`,
  [issue.id, customIssueVisibility()]);
  const {exclusions, unknown} = await approvalExclusions(client, issue, step);
  const configured = round.initialRoster || round.refreshSource;
  const before = (round.groupIds.length || configured) && !unknown ? [] : await activeApprovalPeople(client, round.id);
  return JSON.stringify({row, excluded: [...exclusions].sort(), unknown, before, required: round.requiredApprovals, groups: round.groupIds,
    manual: round.manuallyExcludedGroupUsers, configured, sourceVersion:round.refreshSource ? round.version : null, workflow: round.workflowId, revision: round.configurationVersion});
}

function approvalVoters(client: IssueConnection, access: AccessService, issue: RosterIssue, step: WorkflowApprovalStep,
  round: ApprovalRoundRow, candidates?: string[]) {
  return approvalRosterCandidates(client, access, issue, step, round.groupIds,
    candidates ?? (round.groupIds.length ? undefined : []), round.manuallyExcludedGroupUsers);
}

type Roster = Pick<PreparedRoster, 'people' | 'needsApprovers'>;
type RosterSnapshot = Awaited<ReturnType<typeof capturePermissionReads<Roster>>>;
const computing = new Map<string, Promise<RosterSnapshot>>();

// Votes on one round that prepare at the same time, for the same permission epoch and basis, share
// one computation, so a burst of votes or its retries after a permission change computes the roster
// once. A finished roster is not kept: a later vote reads the directory again.
function sharedRoster(key: string, compute: () => Promise<RosterSnapshot>) {
  const running = computing.get(key);
  if (running) return running;
  const promise = compute();
  computing.set(key, promise);
  const forget = () => { if (computing.get(key) === promise) computing.delete(key); };
  promise.then(forget, forget);
  return promise;
}

async function computeRoster(client: IssueConnection, access: AccessService, issue: RosterIssue, step: WorkflowApprovalStep,
  round: ApprovalRoundRow): Promise<Roster> {
  const people = await currentApprovalVoters(client,access,issue,step,round);
  const needsApprovers = round.groupIds.length > 0 && (people.length > maxApprovalPeople || (round.requiredApprovals
    ? !await approvalGroupQuorum(client, round.groupIds, people, round.requiredApprovals) : people.length === 0));
  return {people, needsApprovers};
}

// Once nobody can tell whom the step leaves out, the people chosen so far stay, and others come from an administrator.
export const approvalFollowsGroups = async (client: IssueConnection, issue: ApprovalIssue, step: WorkflowApprovalStep,
  round: Pick<ApprovalRoundRow, 'groupIds'>) => round.groupIds.length > 0 && !(await approvalExclusions(client,issue,step)).unknown;

export async function currentApprovalVoters(client: IssueConnection, access: AccessService, issue: RosterIssue,
  step: WorkflowApprovalStep, round: ApprovalRoundRow) {
  if (await approvalFollowsGroups(client,issue,step,round)) return approvalVoters(client,access,issue,step,round);
  if (round.groupIds.length || !round.initialRoster && !round.refreshSource)
    return approvalVoters(client,access,issue,step,round,await activeApprovalPeople(client,round.id));
  const candidates = await approvalCandidates(client,access,issue,step,round.manuallyExcludedGroupUsers);
  return eligibleApprovers(client,access,issue,candidates.userIds);
}

// Rosters grow with the number of participants, so they are computed before the shared permission lock.
// The first vote computes on its own connection while the others wait for its result.
export async function prepareApprovalRoster(client: IssueConnection, access: AccessService, issue: FoundIssue,
  id: string, step: WorkflowApprovalStep, epoch: string): Promise<PreparedRoster | undefined> {
  const {rows: [round]} = await client.query<ApprovalRoundRow>(`
    SELECT ${roundColumns},$4::text AS key,$5::text AS title
    FROM workflow_approval_rounds r JOIN issues i ON i.id=r.issue_id
    WHERE r.id=$1 AND r.issue_id=$2 AND r.project_id=$3 AND r.state='pending'
      AND i.type_id=$6 AND i.status_id=r.status_id AND NOT r.approver_limit_exceeded`,
  [id, issue.id, issue.projectId, issue.key, issue.title, issue.typeId]);
  if (round?.statusId !== issue.statusId) return;
  const basis = await rosterBasis(client, issue, step, round);
  const key = createHash('sha256').update(JSON.stringify([round.id, epoch, basis, step])).digest('hex');
  const {value, reads} = await sharedRoster(key,
    () => capturePermissionReads(client, () => computeRoster(client, access, issue, step, round)));
  reusePermissionReads(client, reads);
  return {round, step, basis, ...value};
}

// Under the round lock: the prepared roster stands only if its basis is unchanged.
export async function preparedRosterHolds(client: IssueConnection, prepared: PreparedRoster | undefined,
  issue: FoundIssue, round: ApprovalRoundRow, step: WorkflowApprovalStep) {
  return !!prepared && prepared.round.id === round.id && isDeepStrictEqual(prepared.step, step) &&
    prepared.basis === await rosterBasis(client, issue, step, round);
}
