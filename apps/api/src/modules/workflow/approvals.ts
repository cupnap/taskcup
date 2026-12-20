import {Inject, Injectable} from '@nestjs/common';
import {maxApprovalPeople, tokenAllows, type Actor, type WorkflowApprovalDecision, type WorkflowApprovalPeople,
  type WorkflowApprovalPeoplePatch, type WorkflowApprovalStep, type WorkflowApprovalRound, type WorkflowScheme} from '@taskcup/shared';
import {AccessService, ApiError, Database, resourceNotFound, visibleIssues, type Transaction} from '../../core';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {permissionsChanged, withScopedPermissionSnapshot} from '../../core/permission-snapshot';
import {withWorkflowChecks} from '../../core/workflow-checks';
import {queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {IssueReader, IssueStatusChanges, type FoundIssue, type IssueConnection} from '../issues';
import {activeApprovalPeople, currentApprovalRevision, eligibleApprovers, finishApprovalRosters, initializeApprovalPeople, replaceApprovalPeople, roundColumns,
  type ApprovalIssue, type ApprovalRoundRow} from './approval-storage';
import {approvalFieldIds, approvalGroupQuorum, approvalLimitError, approvalPeopleUnknown, approvalRosterCandidates} from './approval-sources';
import {closedFieldsError, issueHeldFields, nameClosedApprovalFields} from './closed-rules';
import {approvalFollowsGroups, currentApprovalVoters, prepareApprovalRoster, preparedRosterHolds} from './approval-preparation';
import {approvalOutcome, finishApprovalRound, type VoteOutcome} from './approval-outcome';
import {approvalParticipantLimit, liveGroupApprovalParticipants, storedApprovalParticipants,
  selectedApprovalParticipants, selectedApprovalParticipantPage, storedApprovalHasMoreReaders, storedApprovalPreviews, storedApprovalProgress} from './approval-participants';
import {readScheme, selectWorkflow, WorkflowPolicy} from './policy';

type Page = {limit: number; cursor?: string};
type View = 'all' | 'pending' | 'mine' | 'completed';
const newest = {keys: [{column: 'requestedAt', direction: 'desc'}], id: {column: 'id', direction: 'desc'}} as const;
const stale = () => new ApiError(409, 'APPROVAL_STALE', 'This approval has changed. Reload the work item.');
const notApprover = () => new ApiError(403, 'FORBIDDEN', 'Only an assigned approver can sign off');
type GroupRoster = {people: string[]; needsApprovers: boolean};
type RoundAction = 'workflow.approval.vote' | 'issue.edit';

@Injectable()
export class WorkflowApprovals {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(IssueStatusChanges) private readonly statuses: IssueStatusChanges,
    @Inject(WorkflowPolicy) private readonly policy: WorkflowPolicy,
  ) {}

  private async rosterConfiguration(client: IssueConnection, issue: ApprovalIssue & {typeId: string}, active: ApprovalRoundRow) {
    const stale = active.configurationVersion < await currentApprovalRevision(client,issue);
    if (!stale && !active.groupIds.length && !active.initialRoster && !active.refreshSource) return {stale:false};
    const {live} = await readScheme(client,issue.projectId,'none');
    const flow = selectWorkflow(live,issue.typeId);
    const step = flow.approvals?.find(candidate => candidate.statusId===issue.statusId);
    if (!step || flow.id!==active.workflowId) return {stale:true, removed:true};
    return {stale,step};
  }

  private async present(actor: Actor, rows: ApprovalRoundRow[],
    scope: {projectId: string; issueId?: string; inactive?: true; typeId?: string}, client: IssueConnection = this.db.pool,
    voted?: {id: string; roster: GroupRoster}) {
    if (!rows.length) return [];
    const pending = !scope.inactive && rows.some(row => row.state === 'pending');
    const vote = pending && await this.access.can(actor, 'workflow.approval.vote', scope, client, 'write');
    const edit = pending && await this.access.can(actor, 'issue.edit', scope, client, 'write');
    const activeRound = (scope.typeId || voted) && !scope.inactive
      ? rows.find(row => row.state === 'pending' && !row.approverLimitExceeded) : undefined;
    let staleId: string | undefined;
    let removedStepId: string | undefined;
    let liveRoster: Awaited<ReturnType<typeof liveGroupApprovalParticipants>> | undefined;
    if (activeRound && voted?.id === activeRound.id) {
      const {people,needsApprovers} = voted.roster;
      liveRoster = {...await selectedApprovalParticipants(this.db,client,activeRound,people,approvalParticipantLimit),
        needsPeople:needsApprovers,canVote:false};
    } else if (activeRound && scope.typeId) {
      const issue = {...activeRound, id: activeRound.issueId, typeId: scope.typeId};
      const {stale,removed,step} = await this.rosterConfiguration(client,issue,activeRound);
      if (stale) staleId = activeRound.id;
      if (removed) removedStepId = activeRound.id;
      if (step && !stale && await approvalFollowsGroups(client,issue,step,activeRound))
        liveRoster = await liveGroupApprovalParticipants(this.db,client,this.access,issue,activeRound,step,
          {limit:approvalParticipantLimit},actor.id);
      else if (step && !stale) {
        const people = await currentApprovalVoters(client,this.access,issue,step,activeRound);
        const decision = people.includes(actor.id) && await client.query(`SELECT FROM workflow_approval_people
          WHERE round_id=$1 AND user_id=$2 AND decision IS NOT NULL`,[activeRound.id,actor.id]);
        liveRoster = {...await selectedApprovalParticipants(this.db,client,activeRound,people,approvalParticipantLimit),
          needsPeople:people.length < (activeRound.requiredApprovals ?? 1),canVote:!!decision && !decision.rowCount};
      }
    }
    const stored = rows.filter(row => !liveRoster || row.id !== activeRound?.id);
    const previews = await storedApprovalPreviews(this.db,client,stored);
    const progress = await storedApprovalProgress(client,actor.id,stored.flatMap(round =>
      pending && round.state==='pending' && !round.approverLimitExceeded && round.id!==staleId ?
        [{round,paged:!!previews.get(round.id)?.nextCursor}] : []));
    let activeShortfall: boolean | undefined;
    if (activeRound && !liveRoster && !activeRound.groupIds.length) {
      const preview = previews.get(activeRound.id)!;
      const summary = progress.get(activeRound.id);
      const ids = preview.items.map(person => person.id);
      const after = ids.slice().sort().at(-1);
      if (summary?.canVote && !ids.includes(actor.id)) ids.push(actor.id);
      const readers = new Set(await eligibleApprovers(client,this.access,{...activeRound,id:activeRound.issueId},ids));
      preview.items = preview.items.filter(person => readers.has(person.id));
      if (summary) summary.canVote &&= readers.has(actor.id);
      const needed = (activeRound.requiredApprovals ?? 1) - preview.items.length;
      activeShortfall = needed > 0 && !(summary && preview.nextCursor && after &&
        await storedApprovalHasMoreReaders(client,this.access,activeRound,after,needed));
    }
    const shown = rows.map((row): WorkflowApprovalRound => {
      const current = row.id === activeRound?.id ? liveRoster : undefined;
      const page = current ?? previews.get(row.id)!;
      const summary = progress.get(row.id);
      const approvals = page.items;
      const active = row.state === 'pending' && !row.approverLimitExceeded && row.id !== staleId;
      return {
        id: row.id, issueId: row.issueId, key: row.key, title: row.title, name: row.name,
        state: row.id === removedStepId ? 'cancelled' : row.state, version: row.version,
        requestedAt: row.requestedAt.toISOString(), completedAt: row.completedAt?.toISOString() ?? null,
        ...(row.state === 'pending' && row.approverLimitExceeded && {approverLimitExceeded:true}),
        approvals, approvalsCursor:page.nextCursor,
        ...(row.state==='pending' && !row.groupIds.length && {
          approvedCount: summary?.approvedCount ?? approvals.filter(person => person.decision === 'approve').length,
        }),
        requiredApprovals: row.requiredApprovals,
        requiredPerGroup: row.groupIds.length > 0 && row.requiredApprovals !== null,
        needsApprovers: active && !scope.inactive &&
          (current?.needsPeople ?? (row.id===activeRound?.id ? activeShortfall : undefined) ??
            (approvals.length < (row.requiredApprovals ?? 1) || !!summary?.groupShortfall)),
        canVote: active && vote && (current?.canVote ?? summary?.canVote ?? false),
        canManage: active && edit,
      };
    });
    await nameClosedApprovalFields(this.access,client,actor,scope.projectId,
      shown.map((round,index) => ({round,workflowId:rows[index]!.workflowId,statusId:rows[index]!.statusId})));
    return shown;
  }

  async project(actor: Actor, projectId: string, page: Page, view: View) {
    if (!tokenAllows(actor, 'issue.view')) throw new ApiError(403, 'FORBIDDEN', 'Issue read access required');
    const audience = !actor.anonymous && !actor.readProjectId
      ? this.access.issueVisibilityGroups(actor, projectId) : undefined;
    const scope = audience ?? visibleIssues(this.access, actor);
    // Select by the issue primary key before applying the grouped audience. Folding these
    // predicates together can make PostgreSQL rescan the project per round before ANALYZE.
    const source = audience ? `(SELECT id,project_id,number,title,status_id,deleted_at,archived_at,
          security_level_id,author_id,assignee_id FROM issues WHERE id=r.issue_id OFFSET 0) i
          CROSS JOIN approval_audience audience` : `(${scope.sql}) i`;
    const visibility = audience ? `
          AND i.deleted_at IS NULL AND i.archived_at IS NULL
          AND (i.security_level_id IS NULL OR i.security_level_id=ANY(audience.security_levels))
          AND (audience.project_wide OR (audience.author AND i.author_id=$1) OR (audience.assignee AND i.assignee_id=$1))` : '';
    const values = [...scope.values, projectId];
    const project = '$' + values.length;
    const filters: Record<View, string> = {
      all: " AND (r.state<>'pending' OR r.status_id=i.status_id)",
      pending: " AND r.state='pending' AND r.status_id=i.status_id",
      completed: " AND r.state<>'pending'",
      mine: ` AND r.state='pending' AND r.status_id=i.status_id AND EXISTS (SELECT 1 FROM workflow_approval_people a
        WHERE a.round_id=r.id AND a.user_id=$${values.length+1} AND a.removed_at IS NULL AND a.decision IS NULL)`,
    };
    if (view === 'mine') values.push(actor.id);
    const result = await queryPage<ApprovalRoundRow>(this.db, {
      with: audience ? `WITH approval_audience AS MATERIALIZED (${audience.sql}) ` : undefined,
      sql: `SELECT ${roundColumns},(SELECT key FROM projects WHERE id=${project}) || '-' || i.number AS key,i.title
        FROM workflow_approval_rounds r
        JOIN LATERAL (
          SELECT i.number,i.title,i.status_id FROM ${source}
          WHERE i.id=r.issue_id AND i.project_id=r.project_id ${visibility} LIMIT 1
        ) i ON true
        WHERE r.project_id=${project}${filters[view]}`,
      values,
    }, page, newest);
    return {...result, items: await this.present(actor, result.items, {projectId})};
  }

  async issue(actor: Actor, key: string, page: Page) {
    const issue = await this.reader.findReadable(actor, {key});
    const result = await queryPage<ApprovalRoundRow>(this.db, {
      sql: `SELECT ${roundColumns},$3::text AS key,$4::text AS title FROM workflow_approval_rounds r
        WHERE r.issue_id=$1 AND r.project_id=$2 AND (r.state<>'pending' OR r.status_id=$5)`,
      values: [issue.id, issue.projectId, issue.key, issue.title, issue.statusId],
    }, page, newest);
    return {...result, items: await this.present(actor, result.items,
      {projectId: issue.projectId, issueId: issue.id, typeId: issue.typeId, inactive: issue.archivedAt ? true : undefined})};
  }

  async participants(actor: Actor, key: string, id: string, page: Page, view: 'current' | 'stored') {
    const issue = await this.reader.findReadable(actor,{key});
    const client = this.db.pool;
    if (view==='stored' && !await this.access.can(actor,'project.view',{projectId:issue.projectId},client,'read'))
      throw resourceNotFound();
    const {rows: [round]} = await client.query<ApprovalRoundRow>(`
      SELECT ${roundColumns},$5::text AS key,$6::text AS title FROM workflow_approval_rounds r
      WHERE r.id=$1 AND r.issue_id=$2 AND r.project_id=$3 AND (r.state<>'pending' OR r.status_id=$4)`,
    [id,issue.id,issue.projectId,issue.statusId,issue.key,issue.title]);
    if (!round) throw resourceNotFound();
    const active = view==='current' && !issue.archivedAt && round.state==='pending' && !round.approverLimitExceeded;
    if (active && (round.groupIds.length || round.initialRoster || round.refreshSource)) {
      const {stale,step} = await this.rosterConfiguration(client,issue,round);
      if (step && !stale) {
        if (await approvalFollowsGroups(client,issue,step,round)) {
          const {items,nextCursor} = await liveGroupApprovalParticipants(this.db,client,this.access,issue,round,step,page);
          return {items,nextCursor};
        }
        const people = await currentApprovalVoters(client,this.access,issue,step,round);
        return selectedApprovalParticipantPage(this.db,client,round,people,page);
      }
    }
    const stored = await storedApprovalParticipants(this.db,client,round,page);
    if (!active || round.groupIds.length) return stored;
    const readers = new Set(await eligibleApprovers(client,this.access,issue,stored.items.map(person => person.id)));
    return {...stored,items:stored.items.filter(person => readers.has(person.id))};
  }

  private async lockRound(tx: Transaction, actor: Actor, scope: FoundIssue, id: string,
    action: RoundAction, live: WorkflowScheme) {
    const {client} = tx;
    const issue = await this.reader.lockVisibleInProject(actor,scope,client);
    await this.access.requireProject(actor, action, issue.projectId, client, issue.id, 'write');
    await requireLiveMutationToken(client, actor, issue.projectId);
    const {rows: [round]} = await client.query<ApprovalRoundRow>(`SELECT ${roundColumns},$4::text AS key,$5::text AS title
      FROM workflow_approval_rounds r WHERE r.id=$1 AND r.issue_id=$2 AND r.project_id=$3 FOR UPDATE`,
    [id, issue.id, issue.projectId, issue.key, issue.title]);
    if (!round) throw resourceNotFound();
    if (round.state !== 'pending' || round.statusId !== issue.statusId) throw stale();
    if (round.approverLimitExceeded) throw approvalLimitError(409);
    const flow = selectWorkflow(live, issue.typeId);
    const step = flow.approvals?.find(item => item.statusId === issue.statusId);
    if (!step || flow.id !== round.workflowId ||
        step.approvedStatusId !== round.approvedStatusId || step.declinedStatusId !== round.declinedStatusId ||
        round.configurationVersion < await currentApprovalRevision(client, issue))
      throw stale();
    return {issue,round,step};
  }

  private async prepare(client: IssueConnection, actor: Actor, key: string, id: string, action: RoundAction, epoch: string) {
    const issue = await this.reader.find(actor, {key}, client);
    await this.access.requireProject(actor, action, issue.projectId, client, issue.id, 'write');
    const step = selectWorkflow((await readScheme(client,issue.projectId,'none')).live,issue.typeId).approvals
      ?.find(item => item.statusId===issue.statusId);
    return {scope:issue, prepared:step && await prepareApprovalRoster(client,this.access,issue,id,step,epoch)};
  }

  // Prepare before the issue lock, then verify the inputs while serializing the
  // round. Confirm the permission epoch after all participant work, at commit.
  private async lockPrepared(tx: Transaction, actor: Actor, key: string, id: string, action: RoundAction, epoch: string) {
    const {client} = tx;
    const {scope,prepared} = await this.prepare(client,actor,key,id,action,epoch);
    await lockIssueConfiguration(client);
    await lockProjectIssueConfiguration(client,scope.projectId);
    const {live} = await readScheme(client,scope.projectId,'share');
    const locked = await this.lockRound(tx,actor,scope,id,action,live);
    const {issue,round,step} = locked;
    if (!prepared || !await preparedRosterHolds(client,prepared,issue,round,step))
      throw Object.assign(stale(),{code:'40001'});
    if (prepared.people.length>maxApprovalPeople) throw approvalLimitError(409);
    return {...locked,roster:{people:prepared.people,needsApprovers:prepared.needsApprovers}};
  }

  private roundTransaction<T>(work: (tx: Transaction, epoch: string) => Promise<T>) {
    return withWorkflowChecks(this.db, () => {
      let permissionsRetried = false;
      return this.db.transaction(async tx => {
        try {
          return await withScopedPermissionSnapshot(tx.client, epoch => work(tx, epoch));
        } catch (error) {
          // Recheck once when the voting audience changes during a decision. A
          // second change means this round needs a fresh review by the caller.
          if (permissionsChanged(error)) {
            if (permissionsRetried) throw stale();
            permissionsRetried = true;
          }
          throw error;
        }
      });
    });
  }

  private async eligible(client: IssueConnection, issue: ApprovalIssue, step: WorkflowApprovalStep,
    groupIds: string[], candidates?: string[], manuallyExcludedGroupUsers?: string[]) {
    return approvalRosterCandidates(client,this.access,issue,step,groupIds,candidates,manuallyExcludedGroupUsers);
  }

  private async closeIfReady(tx: Transaction, actor: Actor, issue: FoundIssue, round: ApprovalRoundRow, outcome?: VoteOutcome) {
    const {client} = tx;
    const votes = outcome ?? await approvalOutcome(client, round);
    if (!votes.decline && !votes.approve) {
      await client.query('UPDATE workflow_approval_rounds SET version=version+1 WHERE id=$1', [round.id]);
      return {...round, version: round.version+1};
    }
    const target = votes.decline ? round.declinedStatusId : round.approvedStatusId;
    const destination = (await this.policy.placement(issue.projectId, issue.typeId, client)).statuses.find(item => item.id === target);
    const completion = await finishApprovalRound(tx, this.statuses, actor, issue, round.id, votes, destination);
    return {...round, ...completion, version: round.version+1};
  }

  async completeAutomaticOutcome(tx: Transaction, round: ApprovalRoundRow, performer: {id: string; sysadmin: boolean}, decline: boolean) {
    const actor = {...performer, sessionId: ''};
    const issue = await this.reader.find(actor, {id: round.issueId}, tx.client);
    await this.closeIfReady(tx, actor, issue, round, {decline, approve: !decline});
  }

  private async voteInGroup(tx: Transaction, actor: Actor, issue: FoundIssue, round: ApprovalRoundRow,
    roster: GroupRoster, decision: WorkflowApprovalDecision) {
    const {client} = tx;
    if (roster.people.length>maxApprovalPeople) throw approvalLimitError(409);
    const eligible = new Set(roster.people);
    if (!eligible.has(actor.id)) throw notApprover();
    const updated = await client.query(`UPDATE workflow_approval_people SET decision=$3,decided_at=clock_timestamp()
      WHERE round_id=$1 AND user_id=$2 AND decision IS NULL`,[round.id,actor.id,decision]);
    if (!updated.rowCount) {
      // Reconciliation will add new members to the stored roster. Their votes
      // already count against the live admission and quorum in this transaction.
      const inserted = await client.query(`INSERT INTO workflow_approval_people(round_id,user_id,decision,decided_at,removed_at)
        VALUES($1,$2,$3,clock_timestamp(),clock_timestamp()) ON CONFLICT (round_id,user_id) DO NOTHING`,[round.id,actor.id,decision]);
      if (!inserted.rowCount) throw stale();
    }
    const {rows} = await client.query<{user_id:string; decision:WorkflowApprovalDecision}>(`
      SELECT user_id,decision FROM workflow_approval_people WHERE round_id=$1 AND decision IS NOT NULL`,[round.id]);
    const votes = rows.filter(vote => eligible.has(vote.user_id));
    const approved = votes.flatMap(vote => vote.decision==='approve' ? [vote.user_id] : []);
    const decline = votes.some(vote => vote.decision==='decline');
    const approve = !decline && (round.requiredApprovals
      ? await approvalGroupQuorum(client,round.groupIds,approved,round.requiredApprovals) : approved.length===eligible.size);
    const outcome = {decline,approve};
    if (outcome.decline || outcome.approve) {
      // A completed round retains its final audience even if the directory
      // worker has not reached it yet.
      if (round.initialRoster) await initializeApprovalPeople(tx,round,roster.people);
      else {
        const before = await activeApprovalPeople(client,round.id);
        await replaceApprovalPeople(tx,issue,round.id,actor.id,before,roster.people);
        await finishApprovalRosters(tx,[round.id]);
      }
    }
    await this.statuses.record(tx,issue,actor,[{field:'approvalDecision',before:null,after:decision}]);
    const current = await this.closeIfReady(tx,actor,issue,round,outcome);
    return (await this.present(actor,[current],{projectId:issue.projectId,issueId:issue.id},client,
      {id:round.id,roster}))[0]!;
  }

  vote(actor: Actor, key: string, id: string, decision: WorkflowApprovalDecision) {
    return this.roundTransaction(async (tx, epoch) => {
      const {client} = tx;
      const {issue, round, roster} = await this.lockPrepared(tx, actor, key, id, 'workflow.approval.vote', epoch);
      if (round.groupIds.length) return this.voteInGroup(tx,actor,issue,round,roster,decision);
      const before = await activeApprovalPeople(client, id);
      const eligible = roster.people;
      if (!eligible.includes(actor.id)) throw notApprover();
      if (round.initialRoster) await initializeApprovalPeople(tx,round,eligible);
      else {
        await replaceApprovalPeople(tx, issue, id, actor.id, before, eligible);
        await finishApprovalRosters(tx,[id]);
      }
      const {rows: [person]} = await client.query<{decision: WorkflowApprovalDecision | null}>(`
        SELECT decision FROM workflow_approval_people WHERE round_id=$1 AND user_id=$2 AND removed_at IS NULL`, [id, actor.id]);
      if (!person) throw notApprover();
      if (person.decision) throw stale();
      await client.query(`UPDATE workflow_approval_people SET decision=$3,decided_at=clock_timestamp()
        WHERE round_id=$1 AND user_id=$2`, [id, actor.id, decision]);
      await this.statuses.record(tx, issue, actor, [{field: 'approvalDecision', before: null, after: decision}]);
      const current = await this.closeIfReady(tx, actor, issue, round);
      return (await this.present(actor, [current], {projectId: issue.projectId, issueId: issue.id}, client))[0]!;
    });
  }

  people(actor: Actor, key: string, id: string, input: WorkflowApprovalPeople | WorkflowApprovalPeoplePatch) {
    return this.roundTransaction(async (tx, epoch) => {
      const {client} = tx;
      const {issue, round, step, roster} = await this.lockPrepared(tx, actor, key, id, 'issue.edit', epoch);
      if (round.version !== input.version) throw stale();
      if (await approvalPeopleUnknown(client,issue,step) && !await this.access.can(actor,'customfields.manage',{projectId:issue.projectId},client,'write'))
        throw await closedFieldsError(this.access,client,actor,issue.projectId,409,
          [...(await issueHeldFields(client,issue)).values()].filter(({id}) => approvalFieldIds(step).includes(id)));
      if (round.initialRoster) await initializeApprovalPeople(tx,round,roster.people);
      const before = await activeApprovalPeople(client, id);
      const requested = 'approverIds' in input ? input.approverIds : input.add ?? [];
      const referenced = 'approverIds' in input ? requested : [...requested,...(input.remove ?? []),...(input.removeExcept ?? [])];
      const grouped = round.groupIds.length > 0;
      const currentPeople = grouped || round.refreshSource ? roster.people : before;
      const known = new Set(currentPeople);
      const toCheck = [...new Set(grouped ? referenced : requested)].filter(person => !known.has(person));
      const checked = toCheck.length ? await this.eligible(client,issue,step,round.groupIds,toCheck) : [];
      const available = new Set([...roster.people,...checked]);
      const permitted = new Set([...before, ...available]);
      if (referenced.some(person => !permitted.has(person))) throw resourceNotFound();
      let ids: string[];
      if ('approverIds' in input) ids = requested.filter(person => available.has(person));
      else {
        const removed = new Set(input.remove);
        const retained = input.removeExcept && new Set(input.removeExcept);
        const keep = currentPeople.filter(person => !removed.has(person) && (!retained || retained.has(person)));
        ids = [...new Set([...keep,...requested])].filter(person => available.has(person));
      }
      if (ids.length > maxApprovalPeople) throw approvalLimitError(400);
      const scope = {projectId: issue.projectId, issueId: issue.id};
      const selected = new Set(ids);
      const excluded = [...new Set([...round.manuallyExcludedGroupUsers, ...(grouped ? currentPeople : [])])]
        .filter(person => !selected.has(person)).sort();
      const edited = excluded.length !== round.manuallyExcludedGroupUsers.length ||
        excluded.some((person, index) => person !== round.manuallyExcludedGroupUsers[index]);
      if (edited) await client.query('UPDATE workflow_approval_rounds SET manually_excluded_group_users=$2 WHERE id=$1', [id, excluded]);
      const changed = await replaceApprovalPeople(tx, issue, id, actor.id, before, ids);
      await finishApprovalRosters(tx,[id]);
      if (!edited && !changed)
        return (await this.present(actor, [round], scope, client))[0]!;
      tx.publish({type: 'issue.updated', payload: {...scope, actorId: actor.id, fields: ['approvalPeople']}});
      const current = await this.closeIfReady(tx, actor, issue, round);
      return (await this.present(actor, [current], scope, client))[0]!;
    });
  }
}
