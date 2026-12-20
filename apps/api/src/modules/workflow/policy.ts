import './history-fields';
import {requireSiteFeature} from '../../core/site-settings';
import {Inject, Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {
  workflowRuleFields,
  type Action,
  type Actor,
  type Issue,
  type IssuePatch,
  type IssueStatus,
  type IssueTransition,
  type IssueType,
  type WorkflowEdge,
  type WorkflowScheme,
  type WorkflowState,
} from '@taskcup/shared';
import {AccessService, ApiError, type Transaction} from '../../core';
import {unavailableWorkflowPlugin} from '../../core/workflow-checks';
import {
  addIssueWatchers,
  recordIssueChanges,
  IssueTransitionPolicy,
  registerIssueTransitionPolicy,
  type IssueChange,
  type IssueConnection,
  type TransitionAuthorization,
  type ProjectStatusPlacement,
  type TransitionOptions,
  type TransitionPolicy,
  type TransitionStatus,
  type TransitionSubject,
} from '../issues';

import {closedFields} from '../customfields';
import {hasScreenValue} from '../screens';
import {asksForFields, closedFieldsError, issueHeldFields, noHeldFields, withoutClosedInput} from './closed-rules';
import {reusableTransitionScreens} from './screens';
import {PluginWorkflowRules} from './plugin-rules';

import {matchWorkflowPrincipals, prefetchWorkflowRegex, validateWorkflowRules, workflowConditionsAllow, workflowTransitionGuards} from './rule-checks';
import {activeWorkflowResolution, workflowPostFunctions, workflowTransitionWriteLocks, writeWorkflowResolution} from './rule-effects';
import {proposedWorkflowValue, readWorkflowRuleValues} from './rule-values';
import {blockingApproval, cancelApproval, currentApprovalRevision, openApproval, queueApprovalRoster,
  type ApprovalIssue} from './approval-storage';
import {approvalFieldIds, approvalSourceGroups} from './approval-sources';

type Current = Omit<Issue, 'actions' | 'descriptionDocument'>;
const isCurrent = (issue: TransitionSubject | Current): issue is Current => 'status' in issue;
const readsIssue = (edge: WorkflowEdge) =>
  !!edge.conditions?.length || !!edge.properties?.permissions?.some(entry => entry.action === 'issue.transition');

async function currentIssue(issue: TransitionSubject | Current, readIssue?: TransitionOptions['readIssue']) {
  if (isCurrent(issue)) return issue;
  if (!readIssue) throw new Error('Workflow rules need the full issue');
  return readIssue();
}

export const selectWorkflow = (scheme: WorkflowScheme, typeId: string) =>
  scheme.workflows.find((w) => w.typeIds.includes(typeId)) ??
  scheme.workflows.find((w) => !w.typeIds.length)!;

export async function readScheme(
  client: IssueConnection,
  projectId: string,
  lock: 'share' | 'update' | 'none',
) {
  const clause = {share: ' FOR SHARE', update: ' FOR UPDATE', none: ''}[lock];
  const {
    rows: [state],
  } = await client.query<WorkflowState>(
    'SELECT version,live,draft FROM workflow_schemes WHERE project_id=$1' + clause,
    [projectId],
  );
  if (!state) throw new ApiError(404, 'NOT_FOUND', 'Workflow scheme not found');
  return state;
}

// The published scheme as the issues of the project follow it. Its editors read the whole one.
async function readRules(client: IssueConnection, projectId: string, lock: 'share' | 'none') {
  const {live} = await readScheme(client, projectId, lock);
  return {config: asksForFields(live) ? withoutClosedInput(live, await closedFields(client, projectId)) : live};
}

@Injectable()
export class WorkflowPolicy implements TransitionPolicy, OnModuleInit, OnModuleDestroy {
  private release?: () => void;
  constructor(
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueTransitionPolicy) private readonly policies: IssueTransitionPolicy,
    @Inject(PluginWorkflowRules) private readonly appRules:PluginWorkflowRules,
  ) {}
  onModuleInit() {
    this.release = registerIssueTransitionPolicy(this, this.policies);
  }
  onModuleDestroy() {
    this.release?.();
  }

  async lockSchemeForUpdate(projectId: string, client: IssueConnection) {
    const {rows: [state]} = await client.query<{version: number}>(
      'SELECT version FROM workflow_schemes WHERE project_id=$1 FOR SHARE', [projectId],
    );
    return state?.version;
  }

  transitionWriteLocks(projectId: string, statusId: string | undefined, client: IssueConnection) {
    return workflowTransitionWriteLocks(projectId, statusId, client);
  }

  async prefetchRegex(
    issue: Current, statusId: string, actor: Actor, fields: IssuePatch, client: IssueConnection,
    options?: {includeHidden?: boolean},
  ) {
    const edges = selectWorkflow((await readScheme(client, issue.projectId, 'none')).live, issue.typeId).transitions.filter(edge =>
      edge.to === statusId && (edge.from === null || edge.from === issue.statusId) &&
      (options?.includeHidden || !edge.conditions?.some(rule => rule.kind === 'hidden')) &&
      edge.validators?.some(rule => rule.kind === 'regex'));
    if (!edges.length || !await this.access.can(actor, 'issue.transition', {projectId: issue.projectId, issueId: issue.id}, client))
      return;
    const validators = edges.flatMap(edge => (edge.validators ?? []).filter(rule => rule.kind === 'regex'));
    // The write attempt checks the selected edge, permissions and read values again.
    await prefetchWorkflowRegex(validators, issue, actor, fields, this.access, client);
  }

  async onStatusChange(issue: ProjectStatusPlacement['source'], destination: TransitionStatus, client: IssueConnection) {
    if ((issue.status.category !== 'done' && !issue.resolvedAt) || destination.category === 'done') return [];
    return (await this.clearResolutions(client,[issue.id])).get(issue.id) ?? [];
  }

  onProjectStatusChanges(placements: readonly ProjectStatusPlacement[], client: IssueConnection) {
    return this.clearResolutions(client,placements.filter(({source,status})=>
      (source.status.category==='done' || source.resolvedAt) && status.category!=='done').map(({source})=>source.id));
  }

  private async clearResolutions(client: IssueConnection, ids: string[]) {
    if (!ids.length) return new Map<string,IssueChange[]>();
    const {rows} = await client.query<{id:string;before: string}>(
      `UPDATE issues i SET resolution_id=NULL FROM
         (SELECT id,workflow_resolution FROM issues WHERE id=ANY($1::uuid[]) AND resolution_id IS NOT NULL) previous
       WHERE i.id=previous.id RETURNING i.id,previous.workflow_resolution AS before`, [ids],
    );
    return new Map<string,IssueChange[]>(rows.map(({id,before}) => [id,[{field:'resolution',before,after:null}]]));
  }

  async initialStatus(project: {id: string}, type: IssueType, client: IssueConnection, lockedStatusId?: string | null) {
    if (lockedStatusId !== undefined) return lockedStatusId;
    return (await this.lockInitialStatus(project.id, type, client)).statusId;
  }

  async lockInitialStatus(projectId: string, type: IssueType, client: IssueConnection) {
    const {rows: [state]} = await client.query<Pick<WorkflowState, 'version' | 'live'>>(
      'SELECT version,live FROM workflow_schemes WHERE project_id=$1 FOR SHARE', [projectId],
    );
    if (!state) throw new ApiError(404, 'NOT_FOUND', 'Workflow scheme not found');
    const flow = selectWorkflow(state.live,type.id);
    return {statusId:flow.initialStatusId,version:state.version,hasApprovals:!!flow.approvals?.length};
  }

  async afterStatusEntry(tx: Transaction, issue: ApprovalIssue, actor: Actor, initial: boolean) {
    const {rows: [row]} = await tx.client.query<{typeId: string; live: WorkflowScheme}>(
      `SELECT i.type_id AS "typeId",w.live FROM issues i JOIN workflow_schemes w ON w.project_id=i.project_id
       WHERE i.id=$1 AND i.status_id=$2`, [issue.id, issue.statusId],
    );
    if (!row) return [];
    const flow = selectWorkflow(row.live, row.typeId);
    const step = flow.approvals?.find(approval => approval.statusId === issue.statusId);
    return openApproval(tx, issue, flow.id, step, actor, initial);
  }

  async afterTypePlacement(tx: Transaction, projectId: string, issueIds: string[], fromTypeId: string, actor: Actor,
    statusChanged: ReadonlySet<string>, fromWorkflowId?: string) {
    const {live} = await readScheme(tx.client, projectId, 'none');
    const before = fromWorkflowId ?? selectWorkflow(live, fromTypeId).id;
    const {rows} = await tx.client.query<ApprovalIssue & {
      typeId: string; inactive: boolean; pendingFlowId: string | null; pendingStatusId: string | null;
    }>(`SELECT i.id,i.project_id AS "projectId",i.status_id AS "statusId",i.type_id AS "typeId",
        (i.deleted_at IS NOT NULL OR i.archived_at IS NOT NULL) AS inactive,
        r.workflow_id AS "pendingFlowId",r.status_id AS "pendingStatusId"
      FROM issues i LEFT JOIN workflow_approval_rounds r ON r.issue_id=i.id AND r.project_id=i.project_id AND r.state='pending'
      WHERE i.id=ANY($1::uuid[]) AND i.project_id=$2`, [issueIds, projectId]);
    for (const issue of rows) {
      const flow = selectWorkflow(live, issue.typeId);
      const step = issue.inactive ? undefined : flow.approvals?.find(item => item.statusId === issue.statusId);
      if (!step && !issue.pendingFlowId) continue;
      if (!statusChanged.has(issue.id) && flow.id === (issue.pendingFlowId ?? before) &&
          (!issue.pendingFlowId || (step && issue.pendingStatusId === issue.statusId))) continue;
      await recordIssueChanges(tx, issue, actor.id, await openApproval(tx, issue, flow.id, step, actor, false));
    }
  }

  async beforeProjectDeparture(tx: Transaction, issue: Current, actor: Actor) {
    const changes = await cancelApproval(tx, issue.id, actor.id);
    await tx.client.query('DELETE FROM workflow_approval_search WHERE issue_id=$1 AND project_id=$2', [issue.id, issue.projectId]);
    return changes;
  }

  async afterIssueFields(tx: Transaction, issue: Current, actor: Actor, fields: string[]) {
    if (!fields.some(field => field === 'assigneeId' || field.startsWith('customFields.'))) return;
    const {client} = tx;
    const {rows: [round]} = await client.query<{id: string; workflowId: string; configurationVersion: number;
      live: WorkflowScheme}>(`
      SELECT r.id,r.workflow_id AS "workflowId",r.configuration_version AS "configurationVersion",
        w.live
      FROM workflow_approval_rounds r JOIN workflow_schemes w ON w.project_id=r.project_id
      WHERE r.issue_id=$1 AND r.project_id=$2 AND r.status_id=$3 AND r.state='pending'`, [issue.id, issue.projectId, issue.statusId]);
    if (!round) return;
    const flow = selectWorkflow(round.live, issue.typeId);
    const step = flow.approvals?.find(value => value.statusId === issue.statusId);
    if (!step || flow.id !== round.workflowId || round.configurationVersion < await currentApprovalRevision(client, issue)) return;
    const changed = new Set(fields);
    if (!changed.has('assigneeId') && !approvalFieldIds(step).some(id => changed.has('customFields.' + id))) return;
    const sourceChanged = step.source?.kind === 'field' && changed.has('customFields.' + step.source.fieldId);
    if (sourceChanged) {
      const groups = await approvalSourceGroups(client,issue,step);
      await client.query(`UPDATE workflow_approval_rounds SET source_group_ids=$2,
        manually_excluded_group_users='{}',source_refresh_pending=true,roster_refresh_pending=true,
        roster_refresh_actor_id=$3,version=version+1 WHERE id=$1`,[round.id,groups,actor.id]);
    } else await client.query(`UPDATE workflow_approval_rounds SET roster_refresh_pending=true,roster_refresh_actor_id=$2
      WHERE id=$1`,[round.id,actor.id]);
    await queueApprovalRoster(client,issue.projectId,round.id,actor.id);
  }

  async placement(projectId: string, typeId: string, client: IssueConnection) {
    const {live} = await readScheme(client, projectId, 'share');
    const {statusIds,initialStatusId,approvals} = selectWorkflow(live,typeId);
    const statuses = live.statuses.flatMap(({properties: _, ...status}, position) => statusIds.includes(status.id)
      ? [{...status,position:position+1,isDefault:status.id===initialStatusId}] : []);
    return {initialStatusId,statuses,approvalStatusIds:approvals?.length
      ? new Set(approvals.map(approval => approval.statusId))
      : undefined};
  }

  // Mapping into a status of the target workflow may not bypass the rules of the edges that reach it.
  async mappingHasRules(projectId: string, typeId: string, statusId: string, client: IssueConnection) {
    return selectWorkflow((await readScheme(client, projectId, 'share')).live, typeId).transitions.some(edge => edge.to === statusId &&
      !!(edge.conditions?.length || edge.validators?.length || edge.postFunctions?.length));
  }

  async statusForType(issue: Current, typeId: string, client: IssueConnection) {
    const {live} = await readScheme(client, issue.projectId, 'share');
    const flow = selectWorkflow(live, typeId);
    const previousFlow = selectWorkflow(live, issue.typeId);
    if (flow.id !== previousFlow.id && await blockingApproval(client, issue))
      throw new ApiError(409, 'APPROVAL_IN_PROGRESS', 'Complete the approval before changing the work item workflow');
    if (!flow.statusIds.includes(issue.statusId)) return live.statuses.find(status => status.id === flow.initialStatusId)!;
    const status = live.statuses.find(candidate => candidate.id === issue.statusId)!;
    if (!!issue.resolvedAt !== (status.category === 'done') && (await client.query(
      'SELECT 1 FROM workflow_schemes WHERE project_id=$1 AND shared_migration_id IS NOT NULL', [issue.projectId],
    )).rowCount) return status;
  }

  private async enteringApprovalThroughMigration(issue: TransitionSubject, approvalStatuses: string[], client: IssueConnection) {
    if (!approvalStatuses.length) return false;
    const result = await client.query(`SELECT 1 FROM workflow_schemes s
      JOIN shared_workflow_migrations j ON j.id=s.shared_migration_id
      CROSS JOIN LATERAL jsonb_array_elements(j.moves) AS move
      CROSS JOIN LATERAL jsonb_to_recordset(move->'placements') AS p("typeId" uuid,"fromId" uuid,"toId" uuid)
      WHERE s.project_id=$1 AND move->>'projectId'=$1::text AND p."typeId"=$2
        AND p."fromId"=$3 AND p."toId"=ANY($4::uuid[])`,
    [issue.projectId, issue.typeId, issue.statusId, approvalStatuses]);
    return !!result.rowCount;
  }

  private async choices(
    issue: TransitionSubject | Current,
    actor: Actor,
    client: IssueConnection,
    destination?: TransitionStatus,
    {includeHidden = false, readIssue}: TransitionOptions = {},
    refused?: (to: string, field: string) => void,
  ) {
    const {config} = await readRules(client, issue.projectId, destination ? 'share' : 'none');
    if (
      destination &&
      config.statuses.find((status) => status.id === destination.id)?.category !== destination.category
    )
      throw new ApiError(409, 'WORKFLOW_STALE', 'The target status changed during this transition');
    const flow = selectWorkflow(config, issue.typeId);
    if (!flow.statusIds.includes(issue.statusId) &&
        await this.enteringApprovalThroughMigration(issue, (flow.approvals ?? []).map(step => step.statusId), client)) return [];
    const approval = flow.approvals?.find(step => step.statusId === issue.statusId);
    if (approval && await blockingApproval(client, issue))
      return [];
    const possible = flow.transitions.filter(
      (e) =>
        (!destination || e.to === destination.id) &&
        (e.from === null || e.from === issue.statusId) &&
        e.to !== issue.statusId &&
        (!e.onlyAuthor || issue.authorId === actor.id) &&
        (!e.onlyAssignee || issue.assigneeId === actor.id),
    );
    const permitted = new Set<string>();
    for (const action of new Set(possible.map((e) => e.permission))) {
      if (action && (await this.access.can(actor, action, {projectId: issue.projectId, issueId: issue.id}, client)))
        permitted.add(action);
    }
    const valid = possible.filter((edge) => !edge.permission || permitted.has(edge.permission));
    if (!valid.some(readsIssue)) return valid;
    const current = await currentIssue(issue, readIssue);
    const values = await readWorkflowRuleValues(client, current, valid.flatMap(edge => (edge.conditions ?? []).flatMap(workflowRuleFields)), actor, this.access);
    const allowed: WorkflowEdge[] = [];
    for (const edge of valid) {
      if (!await this.propertyAllows(edge, 'issue.transition', actor, current, client)) continue;
      if (!await workflowConditionsAllow(edge, current, actor, this.access, client, values,
        {lock: !!destination, includeHidden, refused: field => refused?.(edge.to, field)})) continue;
      allowed.push(edge);
    }
    return allowed;
  }

  async availableStatuses(
    issue: TransitionSubject | Current,
    candidates: readonly IssueStatus[],
    actor: Actor,
    client: IssueConnection,
    options?: TransitionOptions,
  ) {
    const possible = await this.choices(issue, actor, client, undefined, options);
    const relevant = possible.some(edge => edge.pluginConditions?.length)
      ? possible.filter(edge => candidates.some(candidate => candidate.id === edge.to)) : possible;
    const visible = await this.appRules.visible(issue, actor, relevant, client, options?.filterAppChoices);
    const choices = new Map(visible.map(edge => [edge.to, edge]));
    const guards = [...workflowTransitionGuards(this.access)].filter(guard => guard.available);
    const current = choices.size && guards.length ? await currentIssue(issue, options?.readIssue) : undefined;
    const screens = await reusableTransitionScreens(client, issue, [...choices.values()]);
    const available: (IssueTransition & {transitionName: string; requiredFields?: string[]; notificationEventId?: string})[] = [];
    for (const status of candidates) {
      const edge = choices.get(status.id);
      if (!edge) continue;
      const choice = {...status, transitionName: edge.name, requiredFields: edge.requiredFields, notificationEventId: edge.notificationEventId};
      const screen = edge.screenId ? screens.get(edge.screenId) : edge.screenFields?.length
        ? {name: edge.name, fields: edge.screenFields, required: []} : undefined;
      if (edge.screenId && !screen) continue;
      if (screen) {
        const required = [...new Set([...screen.required, ...(edge.requiredFields ?? [])])];
        Object.assign(choice, {requiredFields: required, screen: {...screen, required}});
      }
      let visible = true;
      for (const guard of guards) {
        if (current && guard.available && !await guard.available({issue: current, destination: choice, actor, client})) {
          visible = false;
          break;
        }
      }
      if (visible) available.push(choice);
    }
    return available;
  }

  private propertyAllows(edge: WorkflowEdge, action: Action, actor: Actor, issue: TransitionSubject, client: IssueConnection) {
    if (edge.properties?.editable === false && ['issue.edit', 'issue.assign', 'permissions.security'].includes(action))
      return false;
    const restriction = edge.properties?.permissions?.find(entry => entry.action === action);
    return restriction ? matchWorkflowPrincipals(this.access, actor, issue, restriction.allow, client) : true;
  }

  private async validate(
    edge: WorkflowEdge,
    destination: IssueTransition,
    issue: Current,
    fields: IssuePatch | undefined,
    actor: Actor,
    client: IssueConnection,
  ) {
    const required = destination.screen?.required ?? edge.requiredFields ?? [];
    const values = await readWorkflowRuleValues(client, issue, required, actor, this.access);
    const missing = required.find(field => !hasScreenValue(proposedWorkflowValue(values, fields, field)));
    if (missing)
      throw new ApiError(422, 'WORKFLOW_REQUIRED_FIELD', 'Complete the required transition field', {field: missing});
    if (
      edge.subtasksDone &&
      (
        await client.query(
          `WITH children AS MATERIALIZED (
             SELECT i.status_id FROM issues i JOIN issue_types t ON t.id=i.type_id
             WHERE i.parent_id=$1 AND i.deleted_at IS NULL AND t.subtask ORDER BY i.id FOR SHARE OF i
           )
           SELECT 1 FROM children c JOIN issue_statuses s ON s.id=c.status_id WHERE s.category<>'done' LIMIT 1`,
          [issue.id],
        )
      ).rowCount
    )
      throw new ApiError(409, 'WORKFLOW_SUBTASKS_OPEN', 'Complete the subtasks before this transition');
  }

  // A person sees no transition that a condition forbids. The attempt tells when the condition is over a field that waits for an administrator.
  async closedRefusal(issue: TransitionSubject | Current, statusIds: readonly string[], actor: Actor, client: IssueConnection,
    options?: TransitionOptions) {
    const held = await issueHeldFields(client, issue);
    if (!held.size) return;
    const fields = new Set<string>();
    await this.choices(issue, actor, client, undefined, options, (to, field) => { if (statusIds.includes(to)) fields.add(field); });
    const waiting = [...fields].flatMap(id => held.get(id) ?? []);
    return waiting.length ? closedFieldsError(this.access, client, actor, issue.projectId, 409, waiting) : undefined;
  }

  async authorize(
    issue: Current,
    destination: IssueTransition,
    actor: Actor,
    fields: IssuePatch | undefined,
    client: IssueConnection,
    options?: TransitionOptions,
    tx?: Transaction,
  ): Promise<IssueChange[] | TransitionAuthorization | undefined> {
    const edge = (await this.choices(issue, actor, client, destination, options)).find((e) => e.to === destination.id);
    if (!edge) throw await this.closedRefusal(issue, [destination.id], actor, client, options)
      ?? new ApiError(409, 'ISSUE_TRANSITION_UNAVAILABLE', 'Transition is no longer available');
    return this.applyEdge(edge, destination, issue, actor, fields, client, tx);
  }

  async authorizeWorkflowOutcome(issue: Current, destination: IssueTransition, actor: Actor, proof: string, client: IssueConnection, tx?: Transaction) {
    const {rowCount} = await client.query(`SELECT 1 FROM workflow_approval_rounds
      WHERE id=$1 AND project_id=$2 AND issue_id=$3 AND status_id=$4 AND completed_xid=pg_current_xact_id()
      AND (CASE state WHEN 'approved' THEN approved_status_id WHEN 'declined' THEN declined_status_id END)=$5`,
    [proof, issue.projectId, issue.id, issue.statusId, destination.id]);
    if (!rowCount) throw new ApiError(409, 'ISSUE_TRANSITION_UNAVAILABLE', 'Approval outcome is unavailable');
    const {config} = await readRules(client, issue.projectId, 'share');
    const flow = selectWorkflow(config, issue.typeId);
    const step = flow.approvals?.find(value => value.statusId === issue.statusId);
    const edge = flow.transitions.find(value => value.to === destination.id && (value.from === null || value.from === issue.statusId));
    if (!step || !edge || (step.approvedStatusId !== destination.id && step.declinedStatusId !== destination.id))
      throw new ApiError(409, 'WORKFLOW_STALE', 'The approval outcome changed in the workflow');
    return this.applyEdge(edge, destination, issue, actor, undefined, client, tx);
  }

  private async applyEdge(edge: WorkflowEdge, destination: IssueTransition, issue: Current, actor: Actor,
    fields: IssuePatch | undefined, client: IssueConnection, tx?: Transaction) {
    if (fields && edge.properties) {
      const required: Action[] = [];
      if (fields.assigneeId !== undefined) required.push('issue.assign');
      if (fields.securityLevelId !== undefined) required.push('permissions.security');
      if (Object.keys(fields).some(field => fields[field as keyof IssuePatch] !== undefined &&
        (field === 'extensions' ? !!Object.keys(fields.extensions ?? {}).length : !['statusId', 'assigneeId', 'securityLevelId'].includes(field))))
        required.push('issue.edit');
      for (const action of required) {
        if (!await this.propertyAllows(edge, action, actor, issue, client))
          throw new ApiError(403, 'FORBIDDEN', 'The transition restricts this edit');
      }
    }
    await this.validate(edge, destination, issue, fields, actor, client);
    const held = edge.requiredFields?.length || edge.validators?.length || edge.postFunctions?.length ? await issueHeldFields(client, issue) : noHeldFields;
    await validateWorkflowRules(edge, issue, actor, fields, this.access, client, held);
    for (const guard of workflowTransitionGuards(this.access)) {
      const context = {issue, destination, actor, client};
      if (guard.available && !await guard.available(context))
        throw new ApiError(409, 'ISSUE_TRANSITION_UNAVAILABLE', 'Transition is no longer available');
      await guard.validate?.({...context, fields});
    }
    if (edge.pluginConditions?.length || edge.pluginValidators?.length || edge.pluginPostFunctions?.length) {
      if (!tx) throw unavailableWorkflowPlugin();
      await this.appRules.before(tx, issue, actor, edge, fields);
      await this.appRules.after(tx, issue, actor, edge);
    }
    const after = workflowPostFunctions(edge.postFunctions, issue, destination, actor, this.access, held);
    const submitted = fields?.resolutionId;
    if (submitted !== undefined && !destination.screen?.fields.includes('resolutionId'))
      throw new ApiError(400, 'INVALID_INPUT', 'Resolution can only be set on a configured transition screen');
    if (submitted !== undefined && edge.resolution)
      throw new ApiError(409, 'WORKFLOW_RESOLUTION_CONFLICT', 'The workflow manages the resolution during this transition');
    const reopening = (issue.status.category === 'done' || !!issue.resolvedAt) && destination.category !== 'done';
    if (reopening && submitted)
      throw new ApiError(409, 'WORKFLOW_RESOLUTION_CONFLICT', 'The workflow clears the resolution when reopening');
    const selection = reopening ? undefined : submitted === undefined ? edge.resolution : submitted;
    if (!edge.assignment && selection === undefined) return after ? {after} : undefined;
    const changes: IssueChange[] = [];
    if (edge.assignment) {
      const after = edge.assignment === 'clear' ? null
        : await this.access.can(actor, 'issue.assignable', {projectId: issue.projectId, issueId: issue.id}, client)
          ? actor.id : issue.assigneeId;
      const patchAssigns = fields?.assigneeId !== undefined && fields.assigneeId !== issue.assigneeId;
      if (patchAssigns && fields.assigneeId !== after)
        throw new ApiError(
          409,
          'WORKFLOW_ASSIGNMENT_CONFLICT',
          'The workflow manages the assignee during this transition',
        );
      if (!patchAssigns && after !== issue.assigneeId) {
        if (after === null) await requireSiteFeature(client, 'unassigned');
        await client.query('UPDATE issues SET assignee_id=$2 WHERE id=$1', [issue.id, after]);
        if (after) await addIssueWatchers(client, issue.id, [after]);
        changes.push({field: 'assigneeId', before: issue.assigneeId, after});
      }
    }
    if (selection !== undefined) {
      const resolution = selection === null ? null : await activeWorkflowResolution(client, selection);
      if (selection !== null && !resolution) {
        if (submitted !== undefined) throw new ApiError(400, 'INVALID_INPUT', 'Unknown workflow resolution');
        throw new ApiError(409, 'WORKFLOW_STALE', 'The workflow resolution is unavailable');
      }
      const changed = await writeWorkflowResolution(client, issue.id, resolution?.id ?? null);
      if (changed) changes.push(changed);
    }
    return after ? {changes, after} : changes;
  }
}
