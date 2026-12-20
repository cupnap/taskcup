import {invokeIssueCollaboration} from './collaboration';
import {checkIssuePreconditions} from './issue-preconditions';
import { Inject, Injectable } from '@nestjs/common';
import { type Action, type Actor, type Issue, type IssuePatch, type IssueSummary } from '@taskcup/shared';
import { AccessService, ApiError, visibleIssues, Database, type Transaction } from '../../core';
import {shouldPrefetchRegex} from '../../core/safe-regex';
import {requireLiveMutationToken} from '../../core/token-admission';
import {resolveIssueScreens} from '../screens';
import {requireFieldsOnScreen, requireScreenValues, submittedScreenFields} from './screen-validation';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {requireSiteFeature} from '../../core/site-settings';
import { addIssueWatchers } from './changes';
import { IssueCreator, type ImportCreation, type IssueCreationOptions } from './create';
import { IssueFieldWrites, issueFields, mergeTransitionChanges } from './field-writes';
import { IssueHierarchy } from './hierarchy';
import { IssueLinks } from './links';
import { IssueReader, type FoundIssue } from './reader';
import { IssueTransitionPolicy, IssueStatusChanges, type TransitionChoice } from './transition';
import {withWorkflowChecks} from '../../core/workflow-checks';
import {
  moveIssueExtensions, parseIssueUpdate, prepareIssueExtensionUpdates, presentIssueExtensions, updateIssueExtensions,
} from './extensions';

type WorkflowWriteOptions = {includeHidden?: boolean};

type IssueUpdateTarget = string | {id:string; projectId?:string};
type IssueUpdateOptions = WorkflowWriteOptions & {
  projectId?: string;
  asMove?: boolean;
  omitDetails?: boolean;
  lockPermissions?: boolean;
  resolveLockedFields?: (tx: Transaction, issue: FoundIssue) =>
    Promise<Pick<IssuePatch,'descriptionVersion'|'labels'|'extensions'>>;
  checkCurrent?: CheckLockedIssue;
  expectedRevision?: IssuePrecondition;
};
type PreparedTransition = {issue: FoundIssue; destination: TransitionChoice};

type CheckLockedIssue = (
  issue: Pick<IssueSummary, 'id' | 'projectId'>,
  tx: Transaction,
) => Promise<void>;

function ensureMutationProject(expected:{projectId?:string}, actual:string) {
  if (expected.projectId && expected.projectId !== actual)
    throw new ApiError(404,'NOT_FOUND','Issue not found');
}

type IssuePrecondition = Partial<Pick<IssueSummary,'updatedAt'|'statusId'>> & {rowVersion?:string};
async function verifyIssuePrecondition(client:Transaction['client'], issue:Pick<IssueSummary,'id'|'updatedAt'|'statusId'>,
  expected?:IssuePrecondition) {
  if ((expected?.updatedAt!==undefined && expected.updatedAt!==issue.updatedAt) ||
      (expected?.statusId!==undefined && expected.statusId!==issue.statusId) ||
      (expected?.rowVersion!==undefined && !(await client.query(
        'SELECT FROM issues WHERE id=$1 AND xmin::text=$2',[issue.id,expected.rowVersion],
      )).rowCount))
    throw new ApiError(409,'CONFLICT','The issue changed since it was read');
}

export function issueUpdateBudgetActions(body:unknown):Action[] {
  const {patch,extensions} = parseIssueUpdate(body);
  const actions:Action[] = [];
  if (Object.keys(patch).some(field => !['assigneeId','statusId','securityLevelId','expected','expectedStatusId'].includes(field)) ||
      Object.keys(extensions).length) actions.push('issue.edit');
  if (patch.assigneeId!==undefined) actions.push('issue.assign');
  if (patch.statusId!==undefined) actions.push('issue.transition');
  if (patch.securityLevelId!==undefined) actions.push('permissions.security');
  return actions;
}

@Injectable()
export class Issues {
  private readonly fieldWrites: IssueFieldWrites;
  private readonly creator: IssueCreator;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(IssueStatusChanges) private readonly transitions: IssueStatusChanges,
    @Inject(IssueTransitionPolicy) private readonly policy: IssueTransitionPolicy,
    @Inject(IssueHierarchy) private readonly hierarchy: IssueHierarchy,
    @Inject(IssueLinks) private readonly links: IssueLinks,
  ) {
    this.fieldWrites = new IssueFieldWrites(access, reader, hierarchy);
    this.creator = new IssueCreator(db,access, reader, transitions, policy, hierarchy, this.fieldWrites);
  }

  async create(actor: Actor, projectId: string, body: unknown, options: IssueCreationOptions = {}) {
    const {result} = await this.db.transaction(tx => this.createInTransaction(tx, actor, projectId, body, undefined, options));
    return result;
  }

  createImportBatch(tx:Transaction,actor:Actor,projectId:string,items:readonly ImportCreation[]) {
    return this.creator.createImportBatch(tx,actor,projectId,items);
  }

  async updateImportedReporter(tx:Transaction,actor:Actor,scope:{id:string;projectId:string},authorId:string,externalName:string|null) {
    await this.access.requireProject(actor,'issue.edit',scope.projectId,tx.client,scope.id,'write');
    await tx.client.query(`UPDATE issues SET author_id=$3,external_author=$4,updated_at=clock_timestamp()
      WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL AND archived_at IS NULL AND security_level_id IS NULL
        AND (author_id,external_author) IS DISTINCT FROM ($3::uuid,$4::text)`,
    [scope.id,scope.projectId,authorId,externalName]);
  }

  async createInTransaction(tx: Transaction, actor: Actor, projectId: string, body: unknown,
    finish?: (issueId: string) => Promise<void>, options: IssueCreationOptions = {}) {
    return this.creator.createInTransaction(tx, actor, projectId, body, finish, options);
  }

  async createBatch(tx: Transaction, actor: Actor, projectId: string, fields: Pick<IssuePatch, 'typeId' | 'parentId'>,
    titles: readonly string[]) {
    return this.creator.createBatch(tx, actor, projectId, fields, titles);
  }

  async removeStagedProjectImportBatch(tx:Transaction,projectId:string,jobId:string,size:number) {
    const {rows} = await tx.client.query<{id:string}>(`WITH batch AS (
      SELECT i.id FROM site_export_project_import_workspace workspace
      JOIN site_export_project_import_items m ON m.job_id=workspace.job_id
      JOIN issues i ON i.id=m.issue_id AND i.project_id=workspace.project_id
      JOIN issue_types t ON t.id=i.type_id
      WHERE workspace.job_id=$1 AND workspace.project_id=$2
      ORDER BY t.hierarchy_level,m.id LIMIT $3
    ) DELETE FROM issues i USING batch WHERE i.id=batch.id RETURNING i.id`,[jobId,projectId,size]);
    return rows.map(({id})=>id);
  }

  async previewHierarchy(actor: Actor, key: string, typeId: string, parentId: string|null) {
    return this.db.transaction(async tx=>{
      const issue=await this.reader.find(actor,{key},tx.client);
      await this.access.requireProject(actor,'issue.edit',issue.projectId,tx.client,issue.id,'write');
      const type=await this.fieldWrites.projectType(tx,issue.projectId,typeId);
      await this.hierarchy.checkMove(tx,actor,issue,{typeId:type.id,parentId},{preview:true});
      return {applied:false,issueKey:issue.key,currentTypeId:issue.typeId,typeId:type.id,parentId};
    });
  }

  update(actor: Actor, key: IssueUpdateTarget, body: unknown, options: IssueUpdateOptions & {omitDetails:true}): Promise<void>;
  update(actor: Actor, key: IssueUpdateTarget, body: unknown, options?: IssueUpdateOptions & {omitDetails?:false}): Promise<Issue>;
  async update(actor: Actor, key: IssueUpdateTarget, body: unknown, options: IssueUpdateOptions = {}): Promise<Issue|void> {
    const result = await this.write(actor, key, body, options);
    if (!options.omitDetails) return result!;
  }

  private async lockForWrite(tx: Transaction, actor: Actor, selector: {key: string} | {id: string; projectId?: string},
    {patch, extensions}: ReturnType<typeof parseIssueUpdate>, options: IssueUpdateOptions) {
    const {client} = tx;
    const changesHierarchy = patch.parentId !== undefined || patch.typeId !== undefined;
    const levelId = patch.securityLevelId;
    // Queued edits already know their project. A write that does not change hierarchy,
    // security or workflow only needs the full work item after the row is locked.
    const target = 'id' in selector && selector.projectId && !changesHierarchy &&
      levelId === undefined && patch.statusId === undefined ? {id: selector.id, projectId: selector.projectId} : null;
    const resolved = target ? undefined : await this.reader.find(actor, selector, client);
    const {id, projectId} = (target ?? resolved)!;
    const previousParent = resolved?.parentId;
    ensureMutationProject(options, projectId);
    if ('projectId' in selector && selector.projectId && projectId !== selector.projectId)
      throw new ApiError(404, 'NOT_FOUND', 'Issue not found');
    const postLocks = patch.statusId === undefined ? undefined
      : await this.policy.transitionWriteLocks(projectId, patch.statusId, client);
    if (resolved && postLocks?.regex && patch.statusId && patch.statusId !== resolved.statusId &&
        !changesHierarchy && shouldPrefetchRegex(client))
      await this.policy.prefetchRegex(resolved, patch.statusId, actor, {...patch, extensions}, client, options);
    await lockIssueConfiguration(client);
    await lockProjectIssueConfiguration(client, projectId);
    const postSecurity = postLocks?.security;
    if (levelId !== undefined || postSecurity) await this.access.lockPermissionChanges(client);
    else if (patch.expected || patch.expectedStatusId || patch.assigneeId || changesHierarchy || postLocks?.assignment || options.asMove || options.lockPermissions)
      await this.access.lockPermissionChanges(client, 'shared');
    if (patch.statusId !== undefined || patch.typeId !== undefined)
      await this.policy.lockSchemeForUpdate(projectId, client, postLocks?.version);
    if (changesHierarchy) await this.access.requireProject(actor, 'issue.edit', projectId, client, id);
    if (changesHierarchy && patch.parentId) await this.hierarchy.findParent(actor, patch.parentId, client);
    if (changesHierarchy || levelId !== undefined || postSecurity) await this.hierarchy.lockProject(client, projectId,
      changesHierarchy ? (patch.parentId === undefined ? previousParent : patch.parentId) : undefined);
    const issue = target ? await this.reader.lockVisibleInProject(actor, target, client)
      : await this.reader.find(actor, selector, client, true);
    if (changesHierarchy && patch.parentId === undefined && issue.parentId !== previousParent)
      throw new ApiError(409, 'CONFLICT', 'The parent issue has changed. Reload it before editing.');
    ensureMutationProject(options, issue.projectId);
    if (issue.projectId !== projectId || (patch.expected && issue.projectId !== patch.expected.projectId))
      throw new ApiError(409,'ISSUE_MOVE_STALE','Work item location changed. Reopen it before editing.');
    await this.access.requireProject(actor, 'issue.view', issue.projectId, client, issue.id, 'write');
    if (options.asMove) {
      await this.access.requireProject(actor, 'issue-ops.move', issue.projectId, client, issue.id);
      await this.access.requireProject(actor, 'issue.create', issue.projectId, client);
    }
    return issue;
  }

  // Post-functions that assign or set a security level need the permission and hierarchy
  // locks the caller did not take, so such a transition goes through the full write.
  private async withoutPostFunctionLocks(client: Transaction['client'], prepared: PreparedTransition) {
    const locks = await this.policy.transitionWriteLocks(prepared.issue.projectId, prepared.destination.id, client);
    return locks?.assignment || locks?.security ? undefined : prepared;
  }

  // Applies the same validated write without assembling the issue card that callers would discard.
  async apply(actor: Actor, key: string | {id: string}, body: unknown, expectedRevision?: IssuePrecondition) {
    await this.write(actor, key, body, {omitDetails: true, expectedRevision});
  }

  // A caller inside its own transaction that already took the configuration, scheme and row locks,
  // read the locked issue and checked issue.transition on it passes the chosen transition.
  async applyTransition(actor: Actor, issue: FoundIssue, destination: TransitionChoice) {
    await this.write(actor, {id: issue.id}, {statusId: destination.id}, {omitDetails: true}, {issue, destination});
  }

  private async write(actor: Actor, key: IssueUpdateTarget, body: unknown, options: IssueUpdateOptions,
    prepared?: PreparedTransition) {
    const selector = typeof key === 'string' ? {key} : key;
    const initial = parseIssueUpdate(body,Boolean(options.resolveLockedFields));
    const write=()=>this.db.transaction(async (tx) => {
      const {client} = tx;
      const locked = prepared && await this.withoutPostFunctionLocks(client, prepared);
      const issue = locked?.issue ?? await this.lockForWrite(tx, actor, selector, initial, options);
      const {id, projectId} = issue;
      if (options.expectedRevision) await verifyIssuePrecondition(client,issue,options.expectedRevision);
      const liveTokenChecked=!!options.projectId;
      if (liveTokenChecked) await requireLiveMutationToken(client, actor, projectId);
      const resolved = options.resolveLockedFields
        ? await this.resolveLockedUpdate(tx,issue,initial,options.resolveLockedFields)
        : initial;
      const {expected,expectedStatusId,...patch} = resolved.patch;
      const {extensions} = resolved;
      await checkIssuePreconditions(this.access,client,actor,issue,patch,expected,expectedStatusId);
      const changesHierarchy = patch.parentId !== undefined || patch.typeId !== undefined;
      const levelId = patch.securityLevelId;
      const requestedType = patch.typeId ? await this.fieldWrites.projectType(tx, projectId, patch.typeId) : issue.type;
      if (patch.typeId) patch.typeId = requestedType.id;
      const typeChanged = requestedType.id !== issue.typeId;
      const typed = typeChanged ? {...issue, type: requestedType, typeId: requestedType.id} : issue;
      let placement = typeChanged ? await this.policy.statusForType(issue, typed.typeId, client) : undefined;
      if (placement && patch.statusId !== undefined && patch.statusId !== placement.id) {
        await this.access.requireProject(actor, 'issue.transition', projectId, client, id);
        const targetFlow = await this.policy.placementForType(projectId, typed.type, client);
        const selected = targetFlow.statuses.find(status => status.id === patch.statusId);
        if (!selected) throw new ApiError(409, 'ISSUE_TRANSITION_UNAVAILABLE', 'Choose a status in the target workflow');
        if (await this.policy.mappingHasRules(projectId, typed.typeId, selected.id, client))
          throw new ApiError(409, 'WORKFLOW_TYPE_TRANSITION', 'Change work type before transitioning to another status');
        placement = selected;
      }
      const destination = locked?.destination ?? (!placement && patch.statusId !== undefined
        ? await this.transitions.prepare(tx, typed, patch.statusId, actor, options) : undefined);
      const screen = new Set<string>(destination?.screen?.fields);
      if (patch.resolutionId !== undefined && !screen.has('resolutionId'))
        throw new ApiError(400, 'INVALID_INPUT', 'Resolution can only be set on a configured transition screen');
      if (issueFields.some((field) => field !== 'assigneeId' && patch[field] !== undefined && !screen.has(field)))
        await this.access.requireProject(actor, 'issue.edit', projectId, client, id);
      if (options.checkCurrent) {
        await this.access.requireProject(actor, 'issue.edit', projectId, client, id, 'write');
        if (!liveTokenChecked) await requireLiveMutationToken(client, actor, projectId);
        await options.checkCurrent(issue, tx);
      }
      if (patch.assigneeId !== undefined && !screen.has('assigneeId'))
        await this.access.requireProject(actor, 'issue.assign', projectId, client, id);
      if (patch.assigneeId === null && issue.assigneeId !== null) await requireSiteFeature(client, 'unassigned');
      const submitted = submittedScreenFields('update', patch, extensions).filter(field => field !== 'statusId');
      const screenSubmissions = submitted.filter(field => screen.has(field));
      const actionScope = {projectId, issueId: id};
      if (screenSubmissions.includes('assigneeId') &&
          !await this.access.workflowIssueAllows(actor, 'issue.assign', actionScope, client, {transitionScreen: true}))
        throw new ApiError(403, 'FORBIDDEN', 'The current status restricts assignment');
      if (screenSubmissions.some(field => field !== 'assigneeId') &&
          !await this.access.workflowIssueAllows(actor, 'issue.edit', actionScope, client, {transitionScreen: true}))
        throw new ApiError(403, 'FORBIDDEN', 'The current status restricts edits');
      const editFields = submitted.filter(field => !screen.has(field));
      const sourceEdit = editFields.length
        ? (await resolveIssueScreens(client, projectId, issue.typeId)).edit : null;
      const editScreen = typeChanged
        ? (await resolveIssueScreens(client, projectId, requestedType.id)).edit : sourceEdit;
      if (!liveTokenChecked && !options.checkCurrent && (editScreen || sourceEdit || destination || placement || expected))
        await requireLiveMutationToken(client, actor, projectId);
      if (destination?.screen?.id) requireFieldsOnScreen(typeChanged ? submitted.filter(field => field !== 'typeId') : submitted, destination.screen);
      if (levelId !== undefined) {
        if (!editScreen) throw new ApiError(400, 'INVALID_INPUT', 'Security level requires a configured issue edit screen');
        await this.access.requireProject(actor, 'permissions.security', projectId, client, id, 'write');
        requireFieldsOnScreen(['securityLevelId'], editScreen);
        await this.hierarchy.validateSecurityLevel(client, actor, {projectId, type: requestedType}, levelId);
      }
      if (typeChanged) requireFieldsOnScreen(['typeId'], sourceEdit);
      const restricted = typeChanged ? editFields.filter(field => field !== 'typeId') : editFields;
      requireFieldsOnScreen(restricted.filter(field => issueFields.some(core => core === field)), editScreen);
      if (patch.expectedAssigneeId !== undefined && patch.expectedAssigneeId !== issue.assigneeId)
        throw new ApiError(409, 'CONFLICT', 'The assignee has changed. Reopen the issue before assigning it.');
      const assignee = await this.fieldWrites.activeAssignee(tx, projectId, patch.assigneeId);
      if (patch.descriptionVersion !== undefined && patch.descriptionVersion !== issue.descriptionVersion)
        throw new ApiError(409, 'CONFLICT', 'Issue description has changed. Reload the issue before editing.');
      if (changesHierarchy) await this.hierarchy.checkMove(tx, actor, issue, patch);
      const status = placement ?? destination;
      const lostNodes: string[] = [];
      const coreFields = new Set<string>();
      if (patch.title !== undefined && patch.title !== issue.title) coreFields.add('title');
      if (patch.labels !== undefined && JSON.stringify(patch.labels) !== JSON.stringify(issue.labels)) coreFields.add('labels');
      const simpleEdit = !changesHierarchy && !status && levelId === undefined;
      const extensionCount = Object.keys(extensions).length;
      // An extension that writes the issue row can include the timestamp in
      // that UPDATE when it owns the whole edit.
      const issueStamp = simpleEdit && extensionCount === 1 && submitted.length === 1 ? {written:false} : undefined;
      const writeExtensions = await prepareIssueExtensionUpdates(tx, this.access, issue, extensions, actor, {
        typeChanged, transition: !!status, lostNodes, coreFields, issueStamp,
      }, screen);
      const stampWithFields = simpleEdit && extensionCount === 0;
      const {changes, description, stamped} = await this.fieldWrites.writeIssueFields(tx, actor, issue, patch, stampWithFields);
      const authorization = destination && await this.transitions.authorize(tx, typed, destination, actor, {...patch, extensions}, options);
      if (authorization) changes.push(...authorization.changes);
      lostNodes.push(...description?.lostNodes ?? []);
      changes.push(...await writeExtensions({...typed,title:patch.title ?? typed.title,labels:patch.labels ?? typed.labels}));
      if (status) changes.push(...await this.transitions.writeStatus(tx, issue, status));
      if (destination?.notificationEventId) await this.transitions.emitNotification(tx, typed, actor, destination.notificationEventId);
      if (levelId !== undefined) await this.hierarchy.setSecurityLevel(tx, actor, typed, levelId);
      const effects = authorization?.after && await this.fieldWrites.runPostFunctions(tx, actor, typed, authorization.after);
      if (effects) {
        changes.push(...effects.changes);
        lostNodes.push(...effects.lostNodes);
      }
      const entered = changes.find(change => change.field === 'statusId');
      if (typeof entered?.after === 'string') {
        changes.push(...await this.policy.afterStatusEntry(tx, {id, projectId, statusId: entered.after}, actor, false));
      } else if (typeChanged) {
        await this.policy.afterTypePlacement(tx, projectId, [id], issue.typeId, actor, new Set());
      }
      if (!entered && changes.length) await this.policy.afterIssueFields(tx, typed, actor, changes.map(change => change.field));
      if (editFields.length > 0 && editScreen) {
        requireFieldsOnScreen(restricted, editScreen);
        await requireScreenValues(client, id, projectId, typed.type, editScreen);
      }
      if (changes.length) {
        if (!stamped && !issueStamp?.written)
          await client.query('UPDATE issues SET updated_at=clock_timestamp() WHERE id=$1', [id]);
        if (!effects?.assigneeSet && assignee && assignee.id !== issue.assigneeId) {
          await this.fieldWrites.checkAssigneeVisibility(tx, assignee, projectId, id);
          await addIssueWatchers(client, id, [assignee.id]);
          await invokeIssueCollaboration(this.db,tx,actor,{projectId,issueId:id},{kind:'assignment',accountId:assignee.id});
        }
        await this.transitions.record(tx, issue, actor, effects ? mergeTransitionChanges(changes) : changes, {
          mentionIds: effects?.wroteDescription ? effects.mentionIds : description?.mentionIds, destination: status,
        });
      }
      if (options.omitDetails) {
        if (!await this.reader.canRead(actor,id,projectId,false,client))
          throw new ApiError(404,'NOT_FOUND','Issue not found');
        return;
      }
      const result = await this.reader.detail(actor, issue, client);
      return lostNodes.length ? {...result, lostNodes: [...new Set(lostNodes)].sort()} : result;
    });
    return initial.patch.statusId === undefined && !options.resolveLockedFields ? write() : withWorkflowChecks(this.db,write);
  }

  private async resolveLockedUpdate(
    tx: Transaction, issue: FoundIssue, initial: ReturnType<typeof parseIssueUpdate>,
    resolve: NonNullable<IssueUpdateOptions['resolveLockedFields']>,
  ) {
    const {extensions: derived, labels, descriptionVersion} = await resolve(tx,issue);
    const extensions = {...initial.extensions,...derived};
    return parseIssueUpdate({
      ...initial.patch,
      ...(labels !== undefined && {labels}),
      ...(descriptionVersion !== undefined && {descriptionVersion}),
      ...(Object.keys(extensions).length > 0 && {extensions}),
    });
  }

  async readExtensionValues(tx: Transaction, actor: Actor, issue: IssueSummary, keys: ReadonlySet<string>) {
    if (!keys.size) return {};
    const [current] = await presentIssueExtensions([issue],actor,tx.client,this.access,false,keys);
    return current?.extensions ?? {};
  }

  mapProjectFields(tx: Transaction, actor: Actor, issue: IssueSummary, input: unknown) {
    const extensions = input === undefined ? {} : parseIssueUpdate({extensions:input}).extensions;
    return updateIssueExtensions(tx,this.access,issue,extensions,actor,
      {projectChanged:true,typeChanged:true,transition:false},new Set());
  }

  mapProjectFieldsInBatch(tx: Transaction, actor: Actor, issues: readonly IssueSummary[]) {
    return moveIssueExtensions(tx,this.access,issues,actor);
  }

  async remove(actor: Actor, key: IssueUpdateTarget, options: {
    eventCaptured?: boolean; onDeleted?: (ids: readonly string[]) => void; projectId?: string; deleteSubtasks?: boolean; notify?: boolean;
    updatedAt?: string;
  } = {}) {
    return this.db.transaction(async (tx) => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      const scope = typeof key !== 'string' && key.projectId ? {id:key.id,projectId:key.projectId}
        : await this.reader.find(actor, typeof key === 'string' ? {key} : key, client);
      ensureMutationProject(options,scope.projectId);
      if (options.projectId) await this.access.lockPermissionChanges(client,'shared');
      await this.access.lockProjectArchive(client, scope.projectId);
      // New hierarchy links hold a shared lock on their parent until commit.
      // Resolve visibility before waiting on the row, then recheck permissions under the lock.
      const visible = visibleIssues(this.access,actor);
      const id = '$' + (visible.values.length+1);
      const {rows:[locked]} = await client.query<{projectId:string;updatedAt:Date}>(
        `SELECT project_id AS "projectId",updated_at AS "updatedAt" FROM issues WHERE id=${id}
           AND CASE WHEN deleted_at IS NULL THEN archived_at IS NULL ELSE false END
           AND EXISTS (SELECT 1 FROM (${visible.sql}) allowed WHERE allowed.id=${id})
         FOR UPDATE`,[...visible.values,scope.id],
      );
      if (!locked || (typeof key !== 'string' && key.projectId && locked.projectId !== scope.projectId))
        throw new ApiError(404, 'NOT_FOUND', 'Issue not found');
      ensureMutationProject(options,locked.projectId);
      if (locked.projectId !== scope.projectId) {
        await this.reader.find(actor, {id:scope.id}, client);
        throw new ApiError(409,'ISSUE_MOVE_STALE','Work item location changed. Reopen it before deleting.');
      }
      await this.access.requireProject(actor, 'issue.delete', scope.projectId, client, scope.id);
      if (options.updatedAt && locked.updatedAt.toISOString() !== options.updatedAt)
        throw new ApiError(409,'CONFLICT','The issue changed since it was read');
      if (options.notify === false)
        await this.access.requireProject(actor, 'bulk.silent', scope.projectId, client, scope.id);
      if (options.projectId) await requireLiveMutationToken(client,actor,scope.projectId);
      if (options.deleteSubtasks === false) {
        // Subtasks share the visible parent's security level. Require project-wide
        // issue browsing before reporting whether the parent has any subtasks.
        const coverage = this.access.issueVisibilityGroups(actor,scope.projectId);
        const {rows:[audience]} = coverage
          ? await client.query<{project_wide:boolean}>(coverage.sql,coverage.values)
          : {rows:[]};
        if (!audience?.project_wide)
          throw new ApiError(403,'FORBIDDEN','Deleting without subtasks requires project-wide issue access');
      }
      const deletedIds = await this.hierarchy.remove(tx, actor, scope, options);
      await this.links.unlinkDeletedIssues(tx, actor, deletedIds);
      options.onDeleted?.(deletedIds);
    });
  }
}

@Injectable()
export class IssueTransitions {
  constructor(
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueStatusChanges) private readonly statuses: IssueStatusChanges,
    @Inject(Database) private readonly db:Database,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(IssueTransitionPolicy) private readonly policy:IssueTransitionPolicy,
    @Inject(IssueHierarchy) private readonly hierarchy:IssueHierarchy,
    @Inject(AccessService) private readonly access:AccessService,
  ) {}

  forIssue(actor:Actor,key:string,options?:Parameters<IssueStatusChanges['forIssue']>[2]) {
    return this.statuses.forIssue(actor,key,options);
  }

  forScope(actor: Actor, scope: {projectId: string; issueId: string}) {
    return this.statuses.forScope(actor, scope);
  }

  async transition(issue: {id: string}, toStatus: string, actor: Actor, fields?: IssuePatch, expected?: IssuePrecondition) {
    await this.issues.apply(actor, {id: issue.id}, {...fields, statusId: toStatus}, expected);
  }

  // For a caller that holds the issue and scheme locks and has already chosen an available transition.
  transitionLocked(issue: FoundIssue, destination: TransitionChoice, actor: Actor) {
    return this.issues.applyTransition(actor, issue, destination);
  }

  async transitionInternal(issue: {id: string}, toStatus: string, actor: Actor, fields?: IssuePatch) {
    await this.issues.update(actor, {id: issue.id}, {...fields, statusId: toStatus}, {includeHidden: true});
  }

  namedRefusal(issue:{id:string}, name:string, actor:Actor) {
    return this.statuses.namedRefusal(actor, {id:issue.id}, name);
  }

  async transitionNamed(issue:{id:string;projectId:string}, name:string, actor:Actor) {
    return withWorkflowChecks(this.db,()=>this.db.transaction(async ({client}) => {
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client, issue.projectId);
      const locks = await this.policy.transitionWriteLocks(issue.projectId, undefined, client);
      if (locks?.security || locks?.assignment) await this.access.lockPermissionChanges(client, locks.security ? 'exclusive' : 'shared');
      await this.policy.lockSchemeForUpdate(issue.projectId,client,locks?.version);
      if (locks?.security) await this.hierarchy.lockProject(client, issue.projectId);
      const current = await this.reader.find(actor,{id:issue.id},client,true);
      if (current.projectId!==issue.projectId) return 'unavailable';
      const target = await this.statuses.named(actor,current,name,client);
      if (!target) return 'unavailable';
      if (target.requiredFields?.length || target.screen?.required.length) return 'required_fields';
      await this.transition(issue,target.id,actor);
      return 'applied';
    }));
  }
}
