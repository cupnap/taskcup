import type {Database} from '../../core/database';
import {invokeIssueCollaboration} from './collaboration';
import {apiMessage} from '../../core/api-messages';
import { addedMentionIds, type Actor, type IssueCreation, type IssuePatch, type RichDocument, type EditorRenderer, type IssueType } from '@taskcup/shared';
import { ApiError, parse, type AccessService, type Transaction } from '../../core';
import { assertIssueConfigNotMigrating, lockIssueCreationConfiguration } from '../../core/issue-configuration';
import { readSiteSetting, requireSiteFeature, siteFeatureDisabled } from '../../core/site-settings';
import { requireLiveMutationToken } from '../../core/token-admission';
import { lockEditorRenderer, readEditorRenderer } from '../editor';
import { resolveIssueScreens } from '../screens';
import { addIssueWatcherPairs, insertIssueWatchers, recordIssueChanges } from './changes';
import { syncChecklist } from './checklist-sync';
import { prepareText, type PreparedText } from './documents';
import { issueAssigneeCandidates, issueCreateRequestSchema, parseIssueCreation, saveIssueExtensions,
  saveIssueExtensionsBatch, supportsIssueExtensionBatchSave } from './extensions';
import { mergeTransitionChanges, type IssueFieldWrites } from './field-writes';
import { importBatchAssignees, importBatchPlacements, type BatchInput } from './import-batch';
import type { IssueHierarchy } from './hierarchy';
import { availableDraftMentions, issueMentionEvent, redactUnavailableMentions, requireMentionRecipients } from './mention-people';
import { missingIssue, type IssueReader } from './reader';
import { requireFieldsOnScreen, requireScreenValues, submittedScreenFields } from './screen-validation';
import type { IssueStatusChanges, IssueTransitionPolicy } from './transition';

export type IssueCreationOptions = {
  includeHidden?: boolean;
  // A copied issue can keep fields that are absent from its creation screen.
  copiedValues?: true;
  securityLevelId?: string | null;
  suppressMentions?: boolean;
  publishCreated?: boolean;
  liveToken?: true;
  reporterId?: string;
  omitDetails?: boolean;
  placeStatus?: boolean;
};

function hiddenIssueCreation(actor: Actor, projectKey: string, number: number): IssueCreation {
  return {
    key: projectKey + '-' + number, hiddenBySecurity: true,
    message: apiMessage('The issue was created but is hidden by the security level.', actor.language),
  };
}

export type ImportedIssueOrigin={number:number;created:string;updated:string;authorId:string;creatorId?:string;externalName?:string};
export type ImportCreation={id:string;body:unknown;source?:ImportedIssueOrigin};

export class IssueCreator {
  constructor(
    private readonly db:Database,
    private readonly access: AccessService,
    private readonly reader: IssueReader,
    private readonly transitions: IssueStatusChanges,
    private readonly policy: IssueTransitionPolicy,
    private readonly hierarchy: IssueHierarchy,
    private readonly fieldWrites: IssueFieldWrites,
  ) {}

  private async creationSecurityLevel(tx: Transaction, actor: Actor, projectId: string, subtask: boolean,
    parentId: string | null, requested?: string | null) {
    const {client} = tx;
    if (subtask) {
      if (requested !== undefined)
        throw new ApiError(409, 'SUBTASK_INHERITS_SECURITY', 'A subtask inherits its parent security level');
      const {rows: [parent]} = await client.query<{level: string | null}>(
        'SELECT effective_issue_security_level(security_level_id) AS level FROM issues WHERE id=$1', [parentId],
      );
      return {id: parent!.level, defer: false};
    }
    if (requested !== undefined) await this.access.requireProject(actor, 'permissions.security', projectId, client);
    if (requested === null) return {id: null, defer: false};
    const {rows: [level]} = await client.query<{id: string; included: boolean}>(
      `SELECT id,principals && permission_subjects($3,project_id,$4) AS included
       FROM permission_levels WHERE project_id=$1 AND NOT retiring
         AND ((id=$2::uuid) OR ($2 IS NULL AND is_default))`, [projectId, requested ?? null, actor.id, actor.sysadmin],
    );
    if (!level && requested) throw new ApiError(404, 'NOT_FOUND', 'Security level not found');
    if (requested && level && !level.included)
      throw new ApiError(409, 'SECURITY_LEVEL_EXCLUDES_ACTOR', 'Choose a security level that includes you');
    return {id: level?.id ?? null, defer: level?.included === false};
  }

  async createInTransaction(tx:Transaction,actor:Actor,projectId:string,body:unknown,
    finish:((issueId:string)=>Promise<void>)|undefined,options:IssueCreationOptions & {omitDetails:true}):
    Promise<{id:string;result:undefined;mentionIds:string[];initialApprovalId?:string}>;
  async createInTransaction(tx:Transaction,actor:Actor,projectId:string,body:unknown,
    finish?: (issueId:string)=>Promise<void>,options?:IssueCreationOptions):
    Promise<{id:string;result:IssueCreation;mentionIds:string[];initialApprovalId?:string}>;
  async createInTransaction(tx: Transaction, actor: Actor, projectId: string, body: unknown,
    finish?: (issueId: string) => Promise<void>, options: IssueCreationOptions = {},
  ): Promise<{id:string;result:IssueCreation|undefined;mentionIds:string[];initialApprovalId?:string}> {
    const {id, hiddenNumber, mentionIds, initialApprovalId} = await this.writeCreatedIssue(tx, actor, projectId, body, finish, options);
    if (options.omitDetails) return {id,result:undefined,mentionIds,initialApprovalId};
    const result = hiddenNumber === null ? await this.reader.detail(actor, {id}, tx.client)
      : hiddenIssueCreation(actor, await this.createdProjectKey(tx, projectId), hiddenNumber);
    return {id, result, mentionIds, initialApprovalId};
  }

  async createBatch(tx: Transaction, actor: Actor, projectId: string, fields: Pick<IssuePatch, 'typeId' | 'parentId'>,
    titles: readonly string[]) {
    const staged = [];
    for (const title of titles)
      staged.push(await this.writeCreatedIssue(tx, actor, projectId, {...fields, title}, undefined, {publishCreated:false}));
    const ids = staged.filter(({hiddenNumber}) => hiddenNumber === null).map(({id}) => id);
    const {items} = await this.reader.bulk(actor, ids, tx.client, undefined, true);
    const byId = new Map(items.filter(issue => !issue.archivedAt).map(issue => [issue.id, issue]));
    const projectKey = ids.length < staged.length ? await this.createdProjectKey(tx, projectId) : undefined;
    return staged.map(({id, hiddenNumber, mentionIds, initialApprovalId}) => {
      const result = hiddenNumber === null ? byId.get(id) : hiddenIssueCreation(actor, projectKey!, hiddenNumber);
      if (!result) throw missingIssue();
      return {id, result, mentionIds, initialApprovalId};
    });
  }

  private async createdProjectKey({client}: Transaction, projectId: string) {
    // A rename can commit while the insert is waiting on the counter. Its snapshot then predates the rename.
    const {rows: [project]} = await client.query<{key: string}>('SELECT key FROM projects WHERE id=$1', [projectId]);
    return project!.key;
  }

  private async writeCreatedIssue(tx: Transaction, actor: Actor, projectId: string, body: unknown,
    finish: ((issueId: string) => Promise<void>) | undefined, options: IssueCreationOptions) {
    const {extensions, ...input} = parseIssueCreation(body);
    const {client} = tx;
    await lockIssueCreationConfiguration(client, projectId);
    const postLocks = input.statusId && !options.placeStatus ? await this.policy.transitionWriteLocks(projectId, input.statusId, client) : undefined;
    await this.access.lockPermissionChanges(client, postLocks?.security ? 'exclusive' : 'shared');
    await this.access.requireIssueCreation(actor, projectId, client);
    if (options.reporterId && !await this.access.can(actor,'admin.users.manage',{},client,'write'))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    const reporterId = options.reporterId ?? actor.id;
    if (options.liveToken || options.placeStatus) await requireLiveMutationToken(client,actor,projectId);
    const {createScreen, template: savedTemplate, ...type} =
      await this.fieldWrites.projectType(tx, projectId, input.typeId, {useTemplate: input.description === undefined});
    if (createScreen) {
      if (!options.liveToken) await requireLiveMutationToken(client, actor, projectId);
      const structuralParent = type.subtask ? ['parentId'] : [];
      if (!options.copiedValues) requireFieldsOnScreen(submittedScreenFields('create', input, extensions),
        createScreen, ['title', 'typeId', ...structuralParent]);
    }
    const assignee = await this.fieldWrites.activeAssignee(tx, projectId, input.assigneeId);
    const {statusId:initialStatus,hasApprovals} = await this.policy.initialStatusForCreate(projectId, type, client, postLocks?.version);
    const placedStatus = options.placeStatus && input.statusId !== undefined && input.statusId !== initialStatus
      ? await this.workflowStatus(client,projectId,type,input.statusId) : undefined;
    if (input.parentId) {
      await this.hierarchy.findParent(actor, input.parentId, client);
      await this.hierarchy.lockProject(client, projectId, input.parentId);
    }
    const parent = input.parentId ? await this.hierarchy.findParent(actor, input.parentId, client) : null;
    const placement = await this.hierarchy.currentPlacement(client, type, parent);
    this.hierarchy.assertPlacement(projectId, placement.type, placement.parent);
    if (type.subtask) {
      await requireSiteFeature(client, 'subtasks');
      if (parent && !await this.access.workflowIssueAllows(actor, 'issue.create', {projectId, issueId: parent.id}, client))
        throw new ApiError(403, 'FORBIDDEN', 'The parent status restricts subtask creation');
    }
    const level = !type.subtask && options.securityLevelId !== undefined
      ? {id: options.securityLevelId, defer: false} : await this.creationSecurityLevel(
      tx, actor, projectId, type.subtask, parent?.id ?? null, input.securityLevelId,
    );
    const template = savedTemplate ?? undefined;
    const hasContent = input.description !== undefined || template !== undefined;
    if (hasContent) await lockEditorRenderer(client, projectId, 'description');
    const renderer = hasContent ? await readEditorRenderer(client, projectId, 'description') : 'rich';
    const draftScope = {projectId, authorId:reporterId, assigneeId:input.assigneeId ?? undefined, securityLevelId:level.id};
    const description = await this.prepareDescription(tx,actor,draftScope,input.description,template,renderer);
    // Allocate the number after preparing the description and validating placement.
    const {rows: [inserted]} = await client.query<{id: string | null; number: number}>(
      `WITH counter AS (
        UPDATE issue_counters SET last_number=last_number+1 WHERE project_id=$1 RETURNING last_number
      ), created AS (
        INSERT INTO issues(project_id,number,title,description,description_doc,description_plain,
          type_id,status_id,priority_id,author_id,assignee_id,labels,due_date,parent_id,resolved_at,security_level_id,creator_id)
        SELECT $1,counter.last_number,$2,$3,$13::jsonb,$14,$9,s.id,p.id,$4,$5,$6,$7,$8,
          CASE WHEN s.category='done' THEN clock_timestamp() END,$12,$15
        FROM counter CROSS JOIN issue_statuses s JOIN project_issue_priorities p ON p.project_id=s.project_id
        WHERE s.project_id=$1 AND s.id=$11
          AND (CASE WHEN $10::uuid IS NULL THEN p.is_default ELSE p.id=$10 END)
        RETURNING id
      )
      SELECT created.id,counter.last_number AS number FROM counter LEFT JOIN created ON true`,
      [projectId, input.title, description.text, reporterId,
        input.assigneeId ?? null, input.labels ?? [], input.dueDate ?? null, input.parentId ?? null,
        type.id, input.priorityId ?? null, placedStatus ?? initialStatus, level.defer ? null : level.id, description.doc && JSON.stringify(description.doc), Boolean(description.plain),actor.id],
    );
    if (!inserted) throw new ApiError(404, 'NOT_FOUND', 'Project not found');
    const {id, number} = inserted;
    if (!id) {
      if (input.priorityId) await assertIssueConfigNotMigrating(client, projectId, 'priorityId', input.priorityId);
      throw new ApiError(404, 'NOT_FOUND', 'Initial issue status or priority not found');
    }
    const created = {id};
    await syncChecklist(tx, created.id, description.doc, true);
    let features;
    if (input.assigneeId !== undefined) {
      await this.access.requireProject(actor, 'issue.assign', projectId, client, created.id);
      if (input.assigneeId === null) {
        features = await readSiteSetting(client, 'features', true);
        if (!features.unassigned) throw siteFeatureDisabled();
      }
      if (!level.defer) await this.fieldWrites.checkAssigneeVisibility(tx, assignee, projectId, created.id);
    }
    if (level.id) await recordIssueChanges(tx, {...created, projectId}, actor.id,
      [{field: 'securityLevelId', before: null, after: level.id}]);
    if (Object.keys(extensions).length) await saveIssueExtensions(tx, await this.reader.find(actor, created, client), extensions, actor, this.access);
    const setLevel = (id: string | null) =>
      client.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [created.id, id]);
    if (level.defer) {
      await setLevel(level.id);
      await this.fieldWrites.checkAssigneeVisibility(tx, assignee, projectId, created.id);
    }
    let assigneeId = input.assigneeId === undefined
      ? await this.fieldWrites.automaticAssignee(tx, projectId, created.id, await issueAssigneeCandidates(tx, projectId, extensions))
      : input.assigneeId;
    features ??= await readSiteSetting(client, 'features', true);
    if (input.assigneeId === undefined && !assigneeId && !features.unassigned) {
      const {rows: [project]} = await client.query<{leadId: string}>(
        'SELECT lead_id AS "leadId" FROM projects WHERE id=$1', [projectId],
      );
      assigneeId = await this.fieldWrites.automaticAssignee(tx, projectId, created.id, [project!.leadId]);
      if (!assigneeId) throw siteFeatureDisabled();
    }
    if (features.watching) await insertIssueWatchers(client, created.id, [reporterId, ...(assigneeId ? [assigneeId] : [])]);
    if (options.publishCreated !== false) tx.publish({type: 'issue.created', payload: {
      projectId, issueId: created.id, actorId: actor.id,
      ...(options.suppressMentions ? {mentionIds: []}
        : await issueMentionEvent(description.text, '', {actor, client, access: this.access}, description.mentionIds)),
    }});
    // The assignee must have access under the final level. Creation-time
    // actions by the reporter use the new row while it is still uncommitted.
    const pendingActions = level.defer && (input.statusId !== undefined || finish !== undefined);
    if (pendingActions) await setLevel(null);
    let postSecurity = false;
    let finalStatusId = placedStatus ?? initialStatus;
    if (placedStatus) await this.access.requireProject(actor,'issue.transition',projectId,client,created.id);
    else if (input.statusId !== undefined && !options.placeStatus) {
      const current = await this.reader.find(actor, created, client);
      const destination = await this.transitions.prepare(tx, current, input.statusId, actor, options);
      if (destination) {
        await requireLiveMutationToken(client, actor, projectId);
        const {changes, after} = await this.transitions.authorize(tx, current, destination, actor, {...input, extensions}, options);
        changes.push(...await this.transitions.writeStatus(tx, current, destination));
        finalStatusId = destination.id;
        const effects = after && await this.fieldWrites.runPostFunctions(tx, actor, current, after);
        postSecurity = !!effects?.securityLevelSet;
        const merged = mergeTransitionChanges([...changes, ...(effects?.changes ?? [])]);
        if (options.publishCreated === false) await recordIssueChanges(tx, current, actor.id, merged);
        else await this.transitions.record(tx, current, actor, merged, {mentionIds: effects?.mentionIds, destination});
      }
    }
    if (finish) await finish(created.id);
    if (pendingActions && !postSecurity) await setLevel(level.id);
    const initialApprovalId = hasApprovals && finalStatusId
      ? await this.openInitialApproval(tx, actor, {id,projectId,statusId:finalStatusId}, options.publishCreated !== false)
      : undefined;
    if (createScreen && !options.copiedValues) await requireScreenValues(client, created.id, projectId, type, createScreen);
    if (assigneeId && !options.copiedValues && options.publishCreated!==false)
      await invokeIssueCollaboration(this.db,tx,actor,{projectId,issueId:created.id},{kind:'assignment',accountId:assigneeId});
    const hiddenNumber = level.defer && !postSecurity ? number : null;
    return {id: created.id, hiddenNumber, mentionIds: options.suppressMentions ? [] : description.mentionIds, initialApprovalId};
  }

  private async openInitialApproval(tx:Transaction,actor:Actor,issue:{id:string;projectId:string;statusId:string}, publish:boolean) {
    let approvalId: string | undefined;
    const initial = publish ? tx : {...tx,publish: (event:Parameters<Transaction['publish']>[0]) => {
      if (event.type === 'workflow.approval.required') approvalId = event.payload.approvalId;
      else tx.publish(event);
    }};
    const changes = await this.policy.afterStatusEntry(initial, issue, actor, true);
    if (publish) await this.transitions.record(tx, issue, actor, changes);
    else await recordIssueChanges(tx,issue,actor.id,changes);
    return approvalId;
  }

  // Imported creation shares the normal workflow, assignment and extension
  // policies. Configurations with per-issue actions use createInTransaction.
  async createImportBatch(tx:Transaction,actor:Actor,projectId:string,items:readonly ImportCreation[]) {
    if (!items.length) return [];
    const schema = issueCreateRequestSchema();
    const inputs:BatchInput[] = items.map(({id,body}) => ({id,...parse(schema,body)}));
    if (inputs.some(input => input.securityLevelId !== undefined)) return null;
    const {client} = tx;
    await lockIssueCreationConfiguration(client,projectId);
    await this.access.lockPermissionChanges(client,'shared');
    await this.access.requireIssueCreation(actor,projectId,client);
    await requireLiveMutationToken(client,actor,projectId);
    if (!await this.access.can(actor,'issue.view',{projectId},client) ||
        (await this.creationSecurityLevel(tx,actor,projectId,false,null)).id) return null;
    const visibility = this.access.issueVisibilityGroups(actor,projectId);
    if (!visibility) return null;
    const {rows:[rights]} = await client.query<{project_wide:boolean;author:boolean}>(visibility.sql,[...visibility.values]);
    if (!rights?.project_wide && !rights?.author) return null;

    await this.policy.lockSchemeForUpdate(projectId,client);
    const placements = await importBatchPlacements(this.hierarchy,tx,actor,projectId,inputs);
    if (!placements) return null;
    const externalParents = new Set(inputs.filter((input,index) => placements[index]!.subtask && input.parentId &&
      !inputs.some(other => other.id === input.parentId)).map(input => input.parentId!));
    for (const issueId of externalParents) {
      if (!await this.access.workflowIssueAllows(actor,'issue.create',{projectId,issueId},client)) return null;
    }
    const settings = new Map<string,{statusId:string;statuses:ReadonlySet<string>;approvalStatusIds?:ReadonlySet<string>;template?:string}>();
    for (const type of new Map(placements.map(type => [type.id,type])).values()) {
      if ((await resolveIssueScreens(client,projectId,type.id)).create) return null;
      if (!await supportsIssueExtensionBatchSave(tx,projectId,type.id,
        inputs.filter((_,index) => placements[index]!.id === type.id).map(input => input.extensions))) return null;
      const workflow = await this.policy.placementForType(projectId,type,client);
      settings.set(type.id,{statusId:workflow.initialStatusId,approvalStatusIds:workflow.approvalStatusIds,statuses:new Set(workflow.statuses.map(status => status.id)),
        template:await this.descriptionTemplate(tx,projectId,type.id)});
    }
    if (inputs.some((input,index) => input.statusId && !settings.get(placements[index]!.id)!.statuses.has(input.statusId)))
      return null;

    const hasContent = inputs.some((input,index) =>
      input.description !== undefined || settings.get(placements[index]!.id)?.template !== undefined);
    if (hasContent) await lockEditorRenderer(client,projectId,'description');
    const renderer = hasContent ? await readEditorRenderer(client,projectId,'description') : 'rich';
    if (inputs.some(input => Object.keys(input.extensions).length)) await this.hierarchy.lockProject(client,projectId);
    const assignees = await importBatchAssignees(this.access,tx,actor,projectId,inputs);
    if (!assignees) return null;
    const rows:(InitialIssue & {id:string})[] = [];
    for (const [index,input] of inputs.entries()) {
      const type = placements[index]!;
      const {statusId:initialStatusId,template} = settings.get(type.id)!;
      const statusId = input.statusId ?? initialStatusId;
      const assigneeId = assignees[index] ?? null;
      const description = await this.prepareDescription(tx,actor,
        {projectId,authorId:actor.id,assigneeId:input.assigneeId ?? undefined,securityLevelId:null},
        input.description, input.description === undefined ? template : undefined,
        input.description === undefined && template === undefined ? 'rich' : renderer);
      rows.push({id:input.id,title:input.title,description:description.text,document:description.doc,plain:Boolean(description.plain),
        typeId:type.id,statusId,priorityId:input.priorityId,reporterId:items[index]!.source?.authorId ?? actor.id,assigneeId,labels:input.labels,
        source:items[index]!.source,
        dueDate:input.dueDate,parentId:input.parentId,securityLevelId:null});
    }
    const inserted = await insertInitialIssues(tx,projectId,actor.id,rows);
    if (inserted.length !== rows.length) throw new ApiError(404,'NOT_FOUND','Initial issue status or priority not found');
    const explicitAssignments = inputs.filter(input => input.assigneeId !== undefined).map(input => input.id);
    if (explicitAssignments.length && (await this.access.can(actor,'issue.assign',{
      projectId,issueIds:explicitAssignments,
    },client)).size !== explicitAssignments.length) throw new ApiError(403,'FORBIDDEN','Permission denied');
    const placed = rows.filter((row,index) => row.statusId !== settings.get(placements[index]!.id)!.statusId).map(row => row.id);
    if (placed.length && (await this.access.can(actor,'issue.transition',{projectId,issueIds:placed},client)).size !== placed.length)
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    for (const row of rows) if (row.document) await syncChecklist(tx,row.id,row.document,true);
    await saveIssueExtensionsBatch(tx,projectId,inputs.map(({id,extensions:fields}) => ({id,fields})),actor,this.access);
    const watchers = rows.flatMap(row => [{issueId:row.id,userId:actor.id},
      ...(row.assigneeId && row.assigneeId !== actor.id ? [{issueId:row.id,userId:row.assigneeId}] : [])]);
    await addIssueWatcherPairs(client,watchers);
    for (const row of rows)
      if (settings.get(row.typeId)?.approvalStatusIds?.has(row.statusId))
        await this.openInitialApproval(tx,actor,{id:row.id,projectId,statusId:row.statusId},false);
    return inserted;
  }

  private async workflowStatus(client:Transaction['client'],projectId:string,type:IssueType,statusId:string) {
    const {statuses} = await this.policy.placementForType(projectId,type,client);
    if (!statuses.some(status => status.id === statusId)) throw new ApiError(404,'NOT_FOUND','Issue status not found');
    return statusId;
  }

  private async descriptionTemplate({client}:Transaction,projectId:string,typeId:string) {
    const {rows:[template]} = await client.query<{description:string}>(
      'SELECT description FROM issue_ops_description_templates WHERE project_id=$1 AND type_id=$2',[projectId,typeId],
    );
    return template?.description;
  }

  private async prepareDescription({client}:Transaction,actor:Actor,
    scope:Parameters<AccessService['draftIssuePeople']>[0],
    value:ReturnType<typeof parseIssueCreation>['description'],template:string|undefined,renderer:EditorRenderer):Promise<PreparedText> {
    if (template !== undefined) {
      const available = await availableDraftMentions(this.access,client,actor,scope,addedMentionIds(template));
      return {text:redactUnavailableMentions(template,available),doc:null,plain:renderer === 'plain',
        mentionIds:renderer === 'plain' ? [] : [...available]};
    }
    return prepareText(client,value ?? '',{renderer,people:async ids => {
      await requireMentionRecipients(this.access,client,actor,scope.projectId,ids);
      return this.access.draftIssuePeople(scope);
    }});
  }

}

type InitialIssue = {
  source?:ImportedIssueOrigin;
  id?:string; title:string; description:string; document:RichDocument|null; plain:boolean; typeId:string;
  statusId:string; priorityId?:string|null; reporterId:string; assigneeId?:string|null;
  labels?:string[]; dueDate?:string|null; parentId?:string|null; securityLevelId:string|null;
};

async function insertInitialIssues({client}:Transaction,projectId:string,creatorId:string,items:InitialIssue[]) {
  const sourceMax = items[0]?.source ? Math.max(...items.map(item => item.source!.number)) : null;
  const {rows:[counter]} = await client.query<{last_number:number}>(
    'UPDATE issue_counters SET last_number=CASE WHEN $3::integer IS NULL THEN last_number+$2 ELSE greatest(last_number,$3) END WHERE project_id=$1 RETURNING last_number',
    [projectId,items.length,sourceMax],
  );
  if (!counter) throw new ApiError(404,'NOT_FOUND','Project not found');
  const {rows} = await client.query<{id:string;key:string}>(
    `WITH inserted AS (
       INSERT INTO issues(id,project_id,number,title,description,description_doc,description_plain,type_id,status_id,
         priority_id,author_id,creator_id,assignee_id,labels,due_date,parent_id,resolved_at,security_level_id,created_at,updated_at,external_author)
       SELECT coalesce(item.id,gen_random_uuid()),$1,coalesce(item.number,$2+item.position),item.title,item.description,item.document,item.plain,item."typeId",s.id,p.id,
         item."reporterId",CASE WHEN item.number IS NULL THEN $4::uuid ELSE coalesce(item."creatorId",item."reporterId") END,item."assigneeId",coalesce(item.labels,'{}'),item."dueDate",item."parentId",
         CASE WHEN s.category='done' THEN clock_timestamp() END,item."securityLevelId",coalesce(item.created,clock_timestamp()),coalesce(item.updated,clock_timestamp()),item."externalName"
       FROM jsonb_to_recordset($3::jsonb) AS item(id uuid,position integer,number integer,created timestamptz,updated timestamptz,"externalName" text,title text,description text,document jsonb,plain boolean,
         "typeId" uuid,"statusId" uuid,"priorityId" uuid,"reporterId" uuid,"creatorId" uuid,"assigneeId" uuid,labels text[],
         "dueDate" date,"parentId" uuid,"securityLevelId" uuid)
       JOIN issue_statuses s ON s.project_id=$1 AND s.id=item."statusId"
       JOIN project_issue_priorities p ON p.project_id=$1
         AND (CASE WHEN item."priorityId" IS NULL THEN p.is_default ELSE p.id=item."priorityId" END)
       ORDER BY item.position RETURNING id,number
     ) SELECT i.id,p.key || '-' || i.number AS key FROM inserted i CROSS JOIN projects p
       WHERE p.id=$1 ORDER BY i.number`,
    [projectId,counter.last_number-items.length,JSON.stringify(items.map((item,index) => ({...item,...item.source,position:index+1}))),creatorId],
  );
  return rows;
}
