import {addWebhookApprovals} from './approval-payload';
import {attachNotificationEvents, type NotificationTarget} from './notification-target';
import {commentAudienceCte} from '../../core/comment-audience';
import {publicTargetSql} from './events';
import { Inject, Injectable } from '@nestjs/common';
import type {DeliveredEvent} from '@taskcup/shared';
import { projectCatalogueOperationSchema, filterSubscriptionOperationSchema, componentOperationSchema, isProjectLifecycleEvent, idSchema, releaseOperationSchema, savedReportOperationSchema, screenKindSchema, systemDirectoryWebhookAction, systemWebhookAction, securitySystemWebhookAction, identityAccountOperationSchema, queryFilterOperationSchema, webhookPayloadSchema, webhookSchemeOperationSchema, type Actor, type RichDocument, type WebhookObject, type WebhookPayload } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, ApiError, intersectReadScopes, visibleIssues } from '../../core';
import { canReadBoardEvent } from '../boards';
import {siteWebhookObjects} from './site-payload';
import { QueryService } from '../query';
import { customFieldHistorySnapshot, presentText, storedText } from '../issues';
import {commentTargetAudienceSql,commentWebhookEvent} from './comment-target';
import {archiveTargetsSql, deletedTargetsSql, keyChange, visibleMoveSources, type MovedFrom} from './issue-move';
import {issueFields, normalFields} from './issue-fields';
import { isLinkEvent, visibleLinkTarget } from './link-access';
import { type SubscriptionRecord, WebhookSubscriptions } from './subscriptions';
import { canReadTeamFields } from './team-fields';
import {editorSettingsObject} from './security-payload';

type IssueObject = Extract<WebhookObject, {kind: 'issue'}>;
type Target = {
  agentId?: string;
  pinned?:boolean; reaction?:NonNullable<IssueObject['comment']>['reaction']; reacted?:boolean;
  formId?: string; formStatus?: 'open'|'submitted'|'locked';
  templateId?: string; schemeId?: string; version?:number; clientId?:string; jobId?:string; typeId?:string;
  issueId?: string; commentId?: string; worklogId?: string; attachmentId?: string; attachmentIds?: string[];
  sprintId?: string; boardId?: string; boardFilterId?: string;
  archived?: true; deleted?: true; movedFrom?: MovedFrom; writerXid?: string;
  development?: NonNullable<IssueObject['development']>[number];
  workflowEvents?: string[]; linkId?: string; relatedIssueIds?: string[]; componentId?: string; targetId?: string; versionId?: string; teamId?: string; reportId?: string;
  importStatus?: 'completed'|'cancelled'|'failed';
};
type Configuration = Extract<WebhookObject, {kind: 'issue-configuration'}>;
type ConfigurationAssignment = Extract<WebhookObject, {kind: 'issue-configuration-assignment'}>;
type ScreenConfiguration = Extract<WebhookObject, {kind: 'screen-configuration'}>;
type ScreenProjectConfiguration = Extract<WebhookObject, {kind: 'screen-project-configuration'}>;
type SsoConfiguration = Extract<WebhookObject,{kind:'sso-configuration'}>;
type SsoTarget = {ssoKind?:SsoConfiguration['configuration'];ssoId?:string;userId?:string;providerId?:string};
type ConfigurationTarget = {
  configurationId?: string; configuration?: Configuration['configuration']; operation?: string;
  typeSchemeId?: string; prioritySchemeId?: string;
  fieldId?: string; contextId?: string; schemeId?: string; screenKind?: ScreenConfiguration['configuration']; typeId?: string;
};
type FieldDefinition = Extract<WebhookObject, {kind: 'custom-field-definition'}>;
type FieldContext = Extract<WebhookObject, {kind: 'custom-field-context'}>;
type FieldConfiguration = Extract<WebhookObject, {kind: 'custom-field-configuration'}>;
type AutomationTarget = {
  ruleId?:string;ruleIds?:string[];runId?:string;status?:'success'|'failed'|'skipped'|'limited';month?:string;threshold?:80|100;
  projectId?:string;monthlyLimit?:number;unlimited?:boolean;inherit?:boolean;
};
type DirectoryChange = Extract<WebhookObject, {kind: 'directory'}>;
type AccessRequest = Extract<WebhookObject, {kind: 'access-request'}>;
type SavedFilter = Extract<WebhookObject, {kind: 'saved-filter'}>;
type FilterSubscription = Extract<WebhookObject, {kind: 'filter-subscription'}>;
type DeliveryTarget = Target & ConfigurationTarget & SsoTarget & AutomationTarget & NotificationTarget & {
  categoryId?:string; shortcutId?:string;
  directoryId?: string; resource?: DirectoryChange['resource']; count?: number; requestId?: string; filterId?: string; subscriptionId?: string;
  targetProjectId?:string;
  installationId?:string;environment?:Extract<WebhookObject,{kind:'plugin-deployment'}>['environment'];
  observabilityId?:string; check?:string; severity?:string; state?:string; component?:string; level?:string; chatId?:string;
  auditId?:string; area?:string; action?:string; outcome?:string; alertId?:string; detection?:string; alertStatus?:string;
  retroscanId?:string;
  planId?:string;
  goalId?: string; homeProjectId?: string; updateId?: string; approvalId?: string;
  approvalState?: 'approved' | 'declined' | 'cancelled';
  backupId?:string; format?:string; enabled?:boolean; sandbox?:boolean; mode?:string;
  dashboardId?: string;
};
type IssueFields = NonNullable<IssueObject['fields']>;
type StoredFields = Omit<IssueFields, 'descriptionDocument'> & {descriptionDoc: RichDocument | null; descriptionPlain: boolean};
type TemplateObject = Extract<WebhookObject, {kind: 'checklistTemplate'}>;
export type DeliveryRecord = {
  id: string; subscription_id: string; event_id: string; event_type: WebhookPayload['event'];
  event_at: Date; project_id: string | null; actor_id: string | null; targets: DeliveryTarget[]; issue_ids: string[];
  source_xid: string | null; created_at: Date; attempt_count: number; queue_generation: string;
};
export type PublicEventReference = Pick<DeliveryRecord,'event_type'|'project_id'|'targets'|'issue_ids'|'source_xid'>;
type Selection = {sql: string; values: readonly unknown[]};
function descriptionChange(value: unknown, key: string) {
  return value && typeof value === 'object' && 'type' in value && value.type === 'doc'
    ? presentText(storedText('', value), key).markdown
    : value;
}

function customValue(input: unknown, fieldId: string): unknown {
  if (typeof input !== 'string') return null;
  try {
    const snapshot: unknown = JSON.parse(input);
    if (Array.isArray(snapshot)) {
      const entry = snapshot.find((value: unknown) => value && typeof value === 'object' && 'id' in value && value.id === fieldId);
      return entry?.value ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

function issueVersionIds(input: unknown): string[] {
  if (typeof input !== 'string') return [];
  try {
    const snapshot: unknown = JSON.parse(input);
    if (Array.isArray(snapshot)) return snapshot.flatMap((row: unknown) => {
      const id = idSchema.safeParse(row && typeof row === 'object' && 'id' in row ? row.id : undefined);
      return id.success ? [id.data] : [];
    });
  } catch {
    return [];
  }
  return [];
}

function presentFields({descriptionDoc, descriptionPlain, description, ...fields}: StoredFields, key: string): IssueFields {
  const {markdown, document} = presentText(storedText(description, descriptionDoc, undefined, descriptionPlain), key);
  return {...fields, description: markdown, descriptionDocument: document};
}

@Injectable()
export class WebhookProjection {
  constructor(
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(WebhookSubscriptions) private readonly subscriptions: WebhookSubscriptions,
    @Inject(QueryService) private readonly query: QueryService,
  ) {}

  async build(client: PoolClient, sub: SubscriptionRecord, job: DeliveryRecord, signal: AbortSignal) {
    const deliveryActor = await this.subscriptions.resolveDeliveryActor(client, sub.projectId, sub.ownerId, sub.actorId,sub.oauthManaged ? sub.id : undefined);
    if (!deliveryActor.actor) return deliveryActor;
    const actor = deliveryActor.actor;
    if (job.event_type==='webhook.test' && sub.transport && sub.transport!=='webhook'
        && !await this.access.can(actor,'security-detect.view',{},client,'read')) return {skip:true} as const;
    if (job.event_type !== 'webhook.test' && job.event_type !== 'workflow.transition.webhook' &&
        !sub.events.includes(job.event_type)) return {skip: true} as const;
    const systemDirectory = systemDirectoryWebhookAction(job.event_type);
    if ((systemDirectory || systemWebhookAction(job.event_type)) &&
        (sub.projectId || job.issue_ids.length || (job.project_id && !isProjectLifecycleEvent(job.event_type))))
      return {skip:true} as const;
    if (job.event_type === 'access-requests.resolved' && !sub.projectId) return {skip: true} as const;
    const visible = await this.visibleObjects(client,actor,job,sub.tql,signal);
    let objects=visible;
    if (sub.oauthTrigger==='versionCreated') objects=visible.filter(object=>object.kind==='release' && object.operation==='create');
    if (sub.oauthTrigger==='issueTransitioned') objects=visible.filter(object=>object.kind==='issue' &&
      object.changes?.some(change=>change.field==='statusId' && change.before!==change.after));
    if (job.event_type !== 'webhook.test' && !objects.length) return {skip: true} as const;
    const body: WebhookPayload = {
      version:1, event:job.event_type, id:job.event_id, time:job.event_at.toISOString(),
      actor: job.actor_id ? {id:job.actor_id} : null, objects,
    };
    return {body:webhookPayloadSchema.parse(body)};
  }

  async recheckSecurity(client:PoolClient,sub:SubscriptionRecord,job:DeliveryRecord,expected:WebhookPayload,signal:AbortSignal) {
    await this.access.lockPermissionChanges(client,'shared');
    const current = await this.build(client,sub,job,signal);
    return 'body' in current && current.body!==undefined &&
      JSON.stringify(current.body.objects)===JSON.stringify(expected.objects);
  }

  async reference(client:PoolClient, eventId:string, projectId:string|null, bulkIssueId?:string,
    bulkType?: 'issue.created' | 'workflow.approval.required'):Promise<PublicEventReference> {
    const {rows:[job]}=await client.query<PublicEventReference>(`
      SELECT CASE WHEN $3::uuid IS NOT NULL THEN coalesce($4::text,CASE WHEN e.type='rest.rank.changed' THEN 'issue.updated' ELSE 'issue.created' END)
        ELSE e.type END AS event_type,
        $2::uuid AS project_id,e.writer_xid::text AS source_xid,
        CASE WHEN $3::uuid IS NOT NULL THEN jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('issueId',$3::uuid,
               'approvalId', CASE WHEN $4='workflow.approval.required' THEN e.payload->'approvals'->($3::uuid::text) END)))
             WHEN e.type='rest.rank.changed' THEN (SELECT jsonb_agg(jsonb_build_object('issueId',id) ORDER BY ordinal)
               FROM jsonb_array_elements_text(e.payload->'issueIds') WITH ORDINALITY item(id,ordinal))
             ELSE jsonb_build_array(jsonb_strip_nulls(${publicTargetSql})) END AS targets,
        CASE WHEN $3::uuid IS NULL AND e.type='rest.rank.changed'
             THEN ARRAY(SELECT id::uuid FROM jsonb_array_elements_text(e.payload->'issueIds') item(id))
             ELSE array_remove(ARRAY[coalesce($3::uuid,(e.payload->>'issueId')::uuid)],NULL) END AS issue_ids
      FROM outbox_events e WHERE e.id=$1 AND ($3::uuid IS NULL OR
        (e.type='issue-ops.bulk.created' AND (e.payload->'issueIds') ? $3::text AND
         ($4 IS DISTINCT FROM 'workflow.approval.required' OR (e.payload->'approvals') ? $3::text)) OR
        (e.type='rest.bulk.created' AND e.payload->'issueProjects'->>($3::text)=$2::text) OR
        (e.type='rest.rank.changed' AND e.payload->>'projectId'=$2::text AND (e.payload->'issueIds') ? $3::text))`,[eventId,projectId,bulkIssueId ?? null,bulkType ?? null]);
    if (!job) throw new Error('Missing public event');
    return job;
  }

  async capturedReference(client:PoolClient,event:DeliveredEvent,projectId:string|null,writerXid:string|null) {
    const {rows:[job]}=await client.query<PublicEventReference>(`
      SELECT e.type AS event_type,$2::uuid AS project_id,$3::text AS source_xid,
        jsonb_build_array(jsonb_strip_nulls(${publicTargetSql})) AS targets,
        array_remove(ARRAY[(e.payload->>'issueId')::uuid],NULL) AS issue_ids
      FROM jsonb_to_record($1::jsonb) e(type text,payload jsonb)`,
    [JSON.stringify({type:event.type,payload:event.payload}),projectId,writerXid]);
    return job!;
  }

  async bulkReference(client:PoolClient,taskId:string,projectId:string|null):Promise<PublicEventReference> {
    const {rows:[targets]}=await client.query<Pick<PublicEventReference,'targets'|'issue_ids'>>(`
      WITH captured AS (
        SELECT (e.value->'payload'->>'issueId')::uuid AS id,
          bool_or((e.value->'payload'->>'archived')::boolean) AS archived,
          bool_or(e.value->>'type'='issue.deleted') AS deleted
        FROM bulk_task_items i CROSS JOIN LATERAL jsonb_array_elements(i.events) e(value)
        WHERE i.task_id=$1 AND e.value->'payload'->>'projectId'=$2 AND e.value->'payload' ? 'issueId'
        GROUP BY id
      )
      SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) AS issue_ids,
        coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('issueId',id,
          'archived',nullif(archived,false),'deleted',nullif(deleted,false))) ORDER BY id),'[]'::jsonb) AS targets
      FROM captured`,[taskId,projectId]);
    return {event_type:'bulk.completed',project_id:projectId,source_xid:null,...targets!};
  }

  async visibleObjects(client:PoolClient, actor:Actor, job:PublicEventReference, tql='', signal?:AbortSignal,
    removedIssues:readonly string[]=[]):Promise<WebhookObject[]> {
    if (job.event_type==='devops.changed') return this.development(client,actor,job,tql,signal);
    if (securitySystemWebhookAction(job.event_type) && (job.project_id || job.issue_ids.length || actor.token?.pluginInstallationId)) return [];
    const systemDirectory=systemDirectoryWebhookAction(job.event_type);
    return systemDirectory || job.event_type === 'access-requests.resolved'
      ? await this.directoryObjects(client, actor, job, tql, signal)
      : job.event_type.startsWith('forms.') ? await this.formObjects(client,actor,job,tql,signal)
      : job.event_type.startsWith('automation.') ? await this.automationObjects(client,actor,job)
      : job.issue_ids.length
      ? await this.issues(client, actor, tql, job, signal,removedIssues)
      : await this.otherObjects(client, actor, job);
  }

  private async development(client:PoolClient, actor:Actor, job:PublicEventReference, tql:string, signal?:AbortSignal) {
    const projectId = job.project_id;
    if (!projectId || !job.issue_ids.length || !await this.access.can(actor,'vcs.view',{projectId},client,'read')) return [];
    const canReadSecurity = await this.access.can(actor,'devops.security',{projectId},client,'read');
    const issues = new Map<string,IssueObject>();
    for (const {issueId,development} of job.targets) {
      if (!issueId || !development || (development.kind==='vulnerability' && !canReadSecurity)) continue;
      const item = issues.get(issueId) ?? {kind:'issue',id:issueId,key:'',projectId,development:[]};
      item.development!.push(development);
      issues.set(issueId,item);
    }
    const read = async (db:PoolClient, selection:Selection) => {
      const values = [...selection.values,projectId,job.issue_ids];
      const {rows} = await db.query<{id:string;key:string}>(`
        SELECT i.id,p.key||'-'||i.number AS key FROM (${selection.sql}) v
        JOIN issues i ON i.id=v.id JOIN projects p ON p.id=i.project_id
        WHERE i.project_id=$${values.length-1} AND i.id=ANY($${values.length}::uuid[])
      `,values);
      return rows.flatMap(({id,key})=> {
        const item = issues.get(id);
        return item ? [{...item,key}] : [];
      });
    };
    if (!tql) return read(client,visibleIssues(this.access,actor));
    return this.query.filterIssueSnapshot(actor,tql,job.issue_ids,false,read,signal).catch((error:unknown)=>{
      if (error instanceof ApiError && error.getStatus()===400) return [];
      throw error;
    });
  }

  private async formObjects(client:PoolClient,actor:Actor,job:PublicEventReference,tql:string,signal?:AbortSignal):Promise<WebhookObject[]> {
    const projectId=job.project_id;
    if (!projectId) return [];
    if (job.event_type==='forms.template.changed') {
      if (!await this.access.can(actor,'forms.manage',{projectId},client,'read')) return [];
      return job.targets.flatMap(({templateId:id,operation})=>
        id && (operation==='created' || operation==='updated' || operation==='deleted')
          ? [{kind:'form-template',id,projectId,operation}] : []);
    }
    const read=async (db:PoolClient,scope:Selection) => {
      const grants=this.access.issueReadGrantScope(actor,'forms.read');
      const values=[...scope.values];
      const permissionSql=grants.sql.replace(/\$(\d+)/g,(_,position:string)=>'$'+(values.length+Number(position)));
      values.push(...grants.values);
      const project='$'+values.push(projectId);
      const {rows}=await db.query<{id:string}>(`WITH form_grants AS MATERIALIZED (${permissionSql})
        SELECT i.id FROM (${scope.sql}) i JOIN form_grants g ON g.id=i.project_id
        WHERE i.project_id=${project} AND i.archived_at IS NULL AND i.deleted_at IS NULL
          AND (g.general OR (g.author AND i.author_id=$${values.length+1}) OR (g.assignee AND i.assignee_id=$${values.length+1}))`,
      [...values,actor.id]);
      return rows;
    };
    const visibility=visibleIssues(this.access,actor);
    const load=()=>tql ? this.query.filterIssueSnapshot(actor,tql,job.issue_ids,false,read,signal) : read(client,{
      sql:`SELECT * FROM (${visibility.sql}) i WHERE i.id=ANY($${visibility.values.length+1}::uuid[])`,
      values:[...visibility.values,job.issue_ids],
    });
    try {
      const visible=new Set((await load()).map(issue=>issue.id));
      return job.targets.flatMap(({formId:id,templateId,issueId,formStatus:status})=>
        id && templateId && issueId && status && visible.has(issueId) ?
          [{kind:'issue-form',id,projectId,issueId,templateId,status}] : []);
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()===400) return [];
      throw error;
    }
  }

  private async directoryObjects(client: PoolClient, actor: Actor, job: PublicEventReference, tql: string, signal?: AbortSignal): Promise<WebhookObject[]> {
    const action = systemDirectoryWebhookAction(job.event_type);
    if (action && !await this.access.can(actor, action, {}, client, 'read')) return [];
    switch (job.event_type) {
      case 'identity.directory-policy.changed':
        return [{kind: 'directory-policy'}];
      case 'identity.account.changed':
        return job.targets.flatMap(({userId, operation}) => {
          const valid = identityAccountOperationSchema.safeParse(operation);
          return userId && valid.success ? [{kind: 'directory-account', id: userId, operation: valid.data}] : [];
        });
      case 'permission-directory.changed':
        return job.targets.flatMap<DirectoryChange>(({directoryId, resource, operation}) =>
          resource && (operation === 'created' || operation === 'updated' || operation === 'deleted')
            ? [{kind: 'directory', id: directoryId, resource, operation}] : [],
        );
      case 'query.filters.changed':
        return job.targets.flatMap<SavedFilter>(({filterId, operation}) => {
          const valid = queryFilterOperationSchema.safeParse(operation);
          return filterId && valid.success ? [{kind: 'saved-filter', id: filterId, operation: valid.data}] : [];
        });
      case 'query.filter-subscriptions.changed':
        return job.targets.flatMap<FilterSubscription>(({filterId, subscriptionId, operation}) => {
          const valid = filterSubscriptionOperationSchema.safeParse(operation);
          return filterId && subscriptionId && valid.success
            ? [{kind: 'filter-subscription', id: subscriptionId, filterId, operation: valid.data}] : [];
        });
      case 'access-requests.invited': {
        const count = job.targets.reduce((total, target) => total + (target.count ?? 0), 0);
        return count > 0 ? [{kind: 'invitations', count}] : [];
      }
      case 'plugins.request.changed':
        return job.targets.flatMap(({requestId,operation})=>
          requestId && (operation==='requested' || operation==='approved' || operation==='declined')
            ? [{kind:'plugin-request' as const,id:requestId,operation}] : []);
      case 'plugins.deployment.changed':
        return job.targets.flatMap(({installationId,environment,operation})=>
          installationId && environment && (operation==='installed'||operation==='updated'||operation==='disabled'||
            operation==='enabled'||operation==='uninstalled') ? [{kind:'plugin-deployment' as const,id:installationId,environment,operation}] : []);
      case 'access-requests.resolved': {
        const projectId = job.project_id;
        if (!projectId || !await this.access.can(actor, 'project.members.manage', {projectId}, client, 'read')) return [];
        const visible = new Set(job.issue_ids.length ? (await this.issues(client, actor, tql, job, signal)).map(item => item.id) : []);
        return job.targets.flatMap<AccessRequest>(({issueId, requestId, operation}) =>
          requestId && (operation === 'approved' || operation === 'declined') && (!issueId || visible.has(issueId))
            ? [{kind: 'access-request', id: requestId, projectId, issueId, operation}] : [],
        );
      }
      default:
        return [];
    }
  }

  private issues(client: PoolClient, actor: Actor, tql: string, job: PublicEventReference, signal?: AbortSignal,removedIssues:readonly string[]=[]) {
    if (job.targets.some(({movedFrom}) => movedFrom?.projectId === job.project_id))
      return this.departures(client, actor, job, tql);
    const tombstone = job.event_type === 'issue.deleted' || job.event_type === 'issue-ops.archived';
    const includeInactive = tombstone || removedIssues.length>0 || job.targets.some(({archived,deleted}) => archived || deleted);
    const read = (db: PoolClient, scope: Selection) => job.event_type === 'bulk.completed'
      ? this.bulkIssueReferences(db,scope,job,removedIssues)
      : this.readIssues(db,scope,job,tombstone,actor,removedIssues);
    if (tql) return this.query.filterIssueSnapshot(actor, tql, job.issue_ids, includeInactive, read, signal)
      .catch((error: unknown) => {
        // A field in a saved filter might have been deleted or made unavailable.
        if (error instanceof ApiError && error.getStatus() === 400) return [];
        throw error;
      });
    const scope = visibleIssues(this.access, actor, includeInactive);
    return read(client, {
      sql: `SELECT * FROM (${scope.sql}) i WHERE i.id=ANY($${scope.values.length + 1}::uuid[])`,
      values: [...scope.values, job.issue_ids],
    });
  }

  private async bulkIssueReferences(client: PoolClient, scope: Selection, job: PublicEventReference,removedIssues:readonly string[]) {
    const values: unknown[] = [...scope.values,job.project_id,JSON.stringify(job.targets)];
    const project = '$' + (values.length - 1);
    const targets = '$' + values.length + '::jsonb';
    const removed = removedIssues.length ? ` OR i.id=ANY($${values.push(removedIssues)}::uuid[])` : '';
    const {rows} = await client.query<IssueObject>(
      `SELECT 'issue' AS kind,i.id,p.key||'-'||i.number AS key,i.project_id AS "projectId"
       FROM (${scope.sql}) i JOIN projects p ON p.id=i.project_id
       WHERE i.project_id=${project}
         AND (i.deleted_at IS NULL OR ${deletedTargetsSql(targets,'i.id')}${removed})
         AND (i.archived_at IS NULL OR ${archiveTargetsSql(targets,'i.id')})
       ORDER BY i.number,i.id`,values,
    );
    return rows;
  }

  private async departures(client: PoolClient, actor: Actor, job: PublicEventReference, tql: string) {
    const values: unknown[] = [JSON.stringify(job.targets), job.project_id];
    const visible = visibleMoveSources(this.access,[actor],'$1::jsonb',value => '$'+values.push(value),'$2::uuid');
    const source = {sql:visible,values};
    try {
      const matched = tql ? this.query.matchHistoricalIssueReferences(actor,tql,source) : source;
      if (!matched) return [];
      const {rows} = await client.query<IssueObject>(
        `SELECT 'issue' AS kind,source.id,source.key,source.project_id AS "projectId"
         FROM (${matched.sql}) source ORDER BY source.ordinality`, matched.values,
      );
      return rows;
    } catch (error) {
      if (error instanceof ApiError && error.getStatus() === 400) return [];
      throw error;
    }
  }

  private async readIssues(client: PoolClient, scope: Selection, job: PublicEventReference, tombstone: boolean, actor: Actor,
    removedIssues:readonly string[]) {
    const values: unknown[] = [...scope.values];
    const project = '$' + values.push(job.project_id);
    const perItemWriters = job.targets.some(target => target.writerXid);
    const writer = '$' + values.push(perItemWriters ? JSON.stringify(job.targets) : job.source_xid);
    const changesWriter = perItemWriters
      ? `webhook_writer=ANY(ARRAY(SELECT (target->>'writerXid')::xid8
          FROM jsonb_array_elements(${writer}::jsonb) target WHERE (target->>'issueId')::uuid=i.id))`
      : `webhook_writer=${writer}::xid8`;
    const archive = job.targets.some(({archived}) => archived)
      ? ` OR ${archiveTargetsSql('$'+values.push(JSON.stringify(job.targets))+'::jsonb','i.id')}` : '';
    const moved = job.targets.filter(({movedFrom}) => movedFrom);
    const sourceValues: unknown[] = [JSON.stringify(moved)];
    const sourceReaders = new Set(moved.length ? (await client.query<{id:string}>(
      'SELECT id FROM (' + visibleMoveSources(this.access, [actor], '$1::jsonb', value => '$' + sourceValues.push(value)) + ') sources',
      sourceValues,
    )).rows.map(row => row.id) : []);
    const movedIds = new Set(moved.map(({issueId}) => issueId));
    const componentAccess = !tombstone && job.project_id &&
      await this.access.can(actor, 'components.view', {projectId: job.project_id}, client, 'read');
    const categoryAccess = !tombstone && job.project_id &&
      await this.access.can(actor, 'categories.view', {projectId: job.project_id}, client, 'read');
    const goalAccess = !tombstone && job.project_id &&
      await this.access.can(actor, 'goals.view', {projectId: job.project_id}, client, 'read');
    const teamAccess = !tombstone && await canReadTeamFields(this.access,actor,client);
    const publicFields = '$' + values.push([
      ...normalFields, ...(componentAccess ? ['components'] : []), ...(teamAccess ? ['team'] : []),
      ...(categoryAccess && !moved.length ? ['category'] : []), ...(goalAccess ? ['goals'] : []),
    ]);
    const components = componentAccess ? ` || coalesce((
      SELECT jsonb_build_object('componentIds',array_agg(ic.component_id ORDER BY ic.component_id))
      FROM issue_components ic WHERE ic.issue_id=i.id HAVING count(*)>0
    ),'{}'::jsonb)` : '';
    const team = teamAccess ? " || jsonb_strip_nulls(jsonb_build_object('teamId',i.team_id))" : '';
    const category = categoryAccess ? ` || jsonb_strip_nulls(jsonb_build_object('categoryId',(
      SELECT membership.category_id FROM issue_categories membership WHERE membership.issue_id=i.id
    )))` : '';
    const goals = goalAccess ? ` || jsonb_strip_nulls(jsonb_build_object('goalIds',(
      SELECT array_agg(l.goal_id ORDER BY l.goal_id)
      FROM goal_issue_links l JOIN project_goals g ON g.id=l.goal_id JOIN webhook_goal_projects allowed ON allowed.id=g.project_id
      WHERE l.issue_id=i.id
    )))` : '';
    const fields = issueFields + components + team + category + goals;
    const projects = this.access.accessibleProjects(actor, 'project.view', 'read');
    const readableProjects = projects.sql.replace(/\$(\d+)/g, (_, position: string) => '$' + (values.length + Number(position)));
    values.push(...projects.values);
    let goalScope = '';
    if (goalAccess) {
      const visible = intersectReadScopes(this.access.accessibleProjects(actor, 'goals.view', 'read'), projects);
      const sql = visible.sql.replace(/\$(\d+)/g, (_, position: string) => '$' + (values.length + Number(position)));
      values.push(...visible.values);
      goalScope = `, webhook_goal_projects AS MATERIALIZED (SELECT id FROM (${sql}) goal_projects)`;
    }
    let linkVisibility = '';
    const removed = !tombstone && removedIssues.length ? '$'+values.push(removedIssues)+'::uuid[]' : null;
    if (isLinkEvent(job.event_type)) {
      const deleted = job.event_type === 'issue.link.deleted';
      const peers = visibleIssues(this.access, actor, deleted || !!removed);
      const readable = peers.sql.replace(/\$(\d+)/g, (_, position: string) => '$' + (values.length + Number(position)));
      const peerVisibility = !deleted && removed ? `SELECT * FROM (${readable}) eligible WHERE archived_at IS NULL` : readable;
      values.push(...peers.values);
      const targets = '$' + values.push(JSON.stringify(job.targets)) + '::jsonb';
      linkVisibility = ' AND ' + visibleLinkTarget(peerVisibility, targets, 'i.id',
        deleted?'true':removed?`related.id=ANY(${removed})`:'false');
    }
    const {rows} = await client.query<Omit<IssueObject,'fields'> & {fields: StoredFields | null; rawChanges: {field:string; before:unknown; after:unknown}[]; applicable: string[]}>(
      `WITH matched AS MATERIALIZED (${scope.sql}), customfield_reference_projects AS MATERIALIZED (${readableProjects})${goalScope}
       SELECT 'issue' AS kind,i.id,p.key||'-'||i.number AS key,i.project_id AS "projectId",
         ${tombstone ? 'NULL' : fields + ` || coalesce(versions.fields,'{}'::jsonb)
           || CASE WHEN estimate.issue_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
             'originalEstimate',estimate.original_seconds,'remainingEstimate',estimate.remaining_seconds) END`} AS fields,
         cf.values AS "customFields",coalesce(cf.applicable,'{}') AS applicable,coalesce(h.changes,'[]') AS "rawChanges"
       FROM matched i JOIN projects p ON p.id=i.project_id
       ${tombstone ? '' : `LEFT JOIN LATERAL (
         SELECT jsonb_object_agg(field,ids) AS fields FROM (
           SELECT field,jsonb_agg(version_id ORDER BY version_id) AS ids
           FROM release_issue_versions WHERE issue_id=i.id GROUP BY field
         ) memberships
       ) versions ON true
       LEFT JOIN worklog_estimates estimate ON estimate.issue_id=i.id`}
       LEFT JOIN LATERAL (
         SELECT jsonb_object_agg(d.id,v.value) FILTER (WHERE v.field_id IS NOT NULL
           AND (d.kind<>'project' OR v.text_value IN (SELECT id::text FROM customfield_reference_projects))) AS values,
                array_agg(d.id::text) AS applicable
         FROM customfield_definitions d LEFT JOIN customfield_values v ON v.field_id=d.id AND v.issue_id=i.id
         WHERE NOT ${tombstone} AND customfield_visible(d,i.project_id,i.type_id)
       ) cf ON true
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(jsonb_build_object('field',field,
           'before',CASE WHEN field LIKE 'customFields.%' THEN ${customFieldHistorySnapshot('field','old_value')} ELSE old_value END,
           'after',CASE WHEN field LIKE 'customFields.%' THEN ${customFieldHistorySnapshot('field','new_value')} ELSE new_value END)
           ORDER BY created_at,id) AS changes
         FROM issue_history WHERE issue_id=i.id AND ${changesWriter} AND webhook_writer IS NOT NULL AND worklog_restriction IS NULL
           ${goalAccess ? "AND (field<>'goals' OR reference_project_id IN (SELECT id FROM webhook_goal_projects))" : ''}
           AND (field=ANY(${publicFields}::text[]) OR
                (field LIKE 'customFields.%' AND substr(field,14)=ANY(cf.applicable)))
       ) h ON ${job.event_type === 'issue.updated' || job.event_type === 'customfields.values.changed' || job.event_type === 'rest.rank.changed'}
       WHERE i.project_id=${project}::uuid${linkVisibility}
         ${job.event_type === 'issue-ops.archived' ? 'AND i.deleted_at IS NULL AND i.archived_at IS NOT NULL'
           : job.event_type === 'issue.deleted' ? '' : `AND (i.deleted_at IS NULL${removed?` OR i.id=ANY(${removed})`:''}) AND (i.archived_at IS NULL${archive})`}`, values,
    );
    const byIssue = new Map(rows.map(({rawChanges, applicable: _applicable, fields, customFields, ...object}) => [
      object.id, {...object, ...(fields && {fields:presentFields(fields, object.key)}), ...(customFields && {customFields}),
        ...(rawChanges.length && {changes: rawChanges.flatMap(({field,before,after}) => {
          if (movedIds.has(object.id) && !sourceReaders.has(object.id)) before = null;
          if (field === 'key') return [{field,before:keyChange(before),after:keyChange(after)}];
          if (field === 'description') return [{field,before:descriptionChange(before,object.key),after:descriptionChange(after,object.key)}];
          if (field === 'fixVersions' || field === 'affectedVersions')
            return [{field, before:issueVersionIds(before), after:issueVersionIds(after)}];
          if (!field.startsWith('customFields.')) return [{field,before,after}];
          const id = field.slice(13);
          const oldValue = customValue(before,id);
          const newValue = customValue(after,id);
          return oldValue === null && newValue === null ? [] : [{field,before:oldValue,after:newValue}];
        })}),
      } as IssueObject,
    ]));
    attachNotificationEvents(job,byIssue);
    if (job.event_type === 'issue-extras.remote-link.changed') {
      for (const {issueId, linkId, operation} of job.targets) {
        const issue = issueId && byIssue.get(issueId);
        if (issue && linkId && (operation === 'created' || operation === 'updated' || operation === 'deleted'))
          (issue.remoteLinks ??= []).push({id: linkId, operation});
      }
    }
    if (job.event_type === 'links.changed') {
      for (const {issueId, linkId, operation, version} of job.targets) {
        const issue = issueId && byIssue.get(issueId);
        if (issue && linkId && version && (operation === 'created' || operation === 'updated' || operation === 'deleted'))
          (issue.externalLinks ??= []).push({id: linkId, operation, version});
      }
    }
    addWebhookApprovals(byIssue, job);
    if (job.event_type === 'issue.attachment.added' || job.event_type === 'issue.attachment.deleted') {
      for (const {issueId, attachmentId, attachmentIds} of job.targets) {
        const issue = issueId && byIssue.get(issueId);
        if (issue && attachmentId) (issue.attachments ??= []).push(...(attachmentIds ?? [attachmentId]).map(id=>({id})));
      }
    }
    const commentTargets = job.targets.filter(({issueId,commentId}) => issueId && byIssue.has(issueId) && commentId);
    const comments = commentTargets.length ? (await client.query<{
      id:string; body:string|null; body_doc:RichDocument|null; body_plain:boolean|null;
    }>(`WITH ${commentAudienceCte('$3','SELECT $4::uuid AS project_id')}
      SELECT target->>'commentId' AS id,c.body,c.body_doc,c.body_plain FROM jsonb_array_elements($1::jsonb) target
      LEFT JOIN issue_comments c ON c.id=(target->>'commentId')::uuid AND c.issue_id=(target->>'issueId')::uuid
      GROUP BY target->>'commentId',c.id
      HAVING bool_and(${commentTargetAudienceSql('target','$2::text','$3','(SELECT keys FROM comment_audience)')})`, [JSON.stringify(commentTargets),job.event_type,actor.id,job.project_id])).rows : [];
    const byComment = new Map(comments.map(comment => [comment.id, comment]));
    const removedWorklog = job.event_type === 'worklog.deleted';
    const worklogIds = job.targets.flatMap(({issueId, worklogId}) =>
      !removedWorklog && issueId && byIssue.has(issueId) && worklogId ? [worklogId] : []);
    const worklogs = new Map(worklogIds.length ? (await client.query<{id: string; issue_id: string; seconds: number; started_at: Date}>(
      'SELECT id,issue_id,seconds,started_at FROM worklog_entries WHERE id=ANY($1::uuid[]) AND restriction IS NULL', [worklogIds],
    )).rows.map(row => [row.id, row]) : []);
    const unique = new Map<string, IssueObject>();
    for (const {issueId, commentId, worklogId, workflowEvents, pinned, reaction, reacted} of job.targets) {
      const issue = issueId && byIssue.get(issueId);
      if (!issue || (job.event_type === 'customfields.values.changed' && !issue.changes?.length)) continue;
      if (worklogId) {
        const worklog = worklogs.get(worklogId);
        if (removedWorklog) unique.set(worklogId, {...issue, worklog: {id: worklogId}});
        else if (worklog?.issue_id === issue.id) unique.set(worklogId, {...issue, worklog: {
          id: worklogId, seconds: worklog.seconds, startedAt: worklog.started_at.toISOString(),
        }});
        continue;
      }
      if (!commentId) {
        if (job.event_type === 'workflow.transition.event' && workflowEvents?.length)
          issue.workflowEvents = [...new Set([...(issue.workflowEvents ?? []), ...workflowEvents])];
        if (!commentWebhookEvent(job.event_type)) unique.set(issue.id, issue);
        continue;
      }
      const comment = byComment.get(commentId);
      if (!comment) continue;
      const id = comment.id;
      if (job.event_type === 'issue.comment.deleted')
        unique.set(id,{...issue,comment:{id}});
      else if (job.event_type === 'comment.pin.changed' && pinned !== undefined)
        unique.set(id,{...issue,comment:{id,pinned}});
      else if (job.event_type === 'comment.reaction.changed' && reaction !== undefined && reacted !== undefined)
        unique.set(id,{...issue,comment:{id,reaction,reacted}});
      else if (comment.body !== null && comment.body_plain !== null) {
        const {markdown, document} = presentText(storedText(comment.body,comment.body_doc,undefined,comment.body_plain),issue.key);
        unique.set(id,{...issue,comment:{id,body:markdown,bodyDocument:document}});
      }
    }
    return [...unique.values()];
  }

  private async automationObjects(client:PoolClient,actor:Actor,job:PublicEventReference):Promise<WebhookObject[]> {
    if (job.project_id ? !await this.access.can(actor,'automation.manage',{projectId:job.project_id},client,'read')
      : !await this.access.can(actor,'automation.admin',{},client,'read')) return [];
    if (job.event_type==='automation.rule.changed') return job.targets.flatMap(({ruleId,ruleIds,operation})=>
      ruleId && (operation==='create' || operation==='update' || operation==='delete')
        ? (ruleIds??[ruleId]).map(id=>({kind:'automation-rule',id,operation})) : []);
    if (job.event_type==='automation.limits.changed') return job.targets.flatMap<Extract<WebhookObject,{kind:'automation-limits'}>>(target=>{
      if ((target.projectId??null)!==job.project_id) return [];
      // Targets omit JSON nulls. Preserve the distinction between an unlimited and a missing value.
      const monthlyLimit=target.unlimited ? null : target.monthlyLimit;
      if (monthlyLimit===undefined || target.version===undefined) return [];
      return [{kind:'automation-limits',monthlyLimit,version:target.version,...(target.projectId && {
        projectId:target.projectId,inherit:target.inherit,
      })}];
    });
    if (job.event_type==='automation.usage.threshold') return job.targets.flatMap(({month,threshold})=>
      month && (threshold===80 || threshold===100) ? [{kind:'automation-usage',month,threshold}] : []);
    const {readableAutomationRuns} = await import('../automation');
    return readableAutomationRuns(this.access,client,actor,job.targets.flatMap(t=>t.runId?[t.runId]:[]));
  }

  private async otherObjects(client: PoolClient, actor: Actor, job: PublicEventReference): Promise<WebhookObject[]> {
    const site = await siteWebhookObjects(client,actor,job,this.access);
    if (site !== undefined) return site;
    const projectId = job.project_id;
    if (job.event_type === 'projects.migration.completed') {
      if (!projectId || !await this.access.can(actor,'projects.migration',{projectId},client,'read')) return [];
      const objects: WebhookObject[] = [];
      for (const {jobId,targetProjectId,count} of job.targets) {
        if (!jobId || !targetProjectId || count===undefined ||
          !await this.access.can(actor,'projects.migration',{projectId:targetProjectId},client,'read')) continue;
        objects.push({kind:'project-migration',id:jobId,projectId,targetProjectId,count});
      }
      return objects;
    }
    if (job.event_type === 'screens.catalogue.changed') {
      if (projectId || !await this.access.can(actor, 'screens.manage', {}, client, 'read')) return [];
      return job.targets.flatMap<ScreenConfiguration>(({configurationId: id, screenKind, operation}) => {
        const kind = screenKindSchema.safeParse(screenKind);
        return id && kind.success && (operation === 'created' || operation === 'updated' || operation === 'deleted')
          ? [{kind: 'screen-configuration', id, configuration: kind.data, operation}] : [];
      });
    }
    if (job.event_type === 'screens.project.changed') {
      if (!projectId || !await this.access.can(actor, 'project.view', {projectId}, client, 'read') ||
        !await this.access.can(actor, 'screens.configure', {projectId}, client, 'read')) return [];
      return job.targets.flatMap<ScreenProjectConfiguration>(({typeId, operation}) =>
        operation === 'assignment' || (operation === 'layout' && typeId)
          ? [{kind: 'screen-project-configuration', id: projectId, projectId, operation, ...(typeId && {typeId})}] : [],
      );
    }
    if (job.event_type === 'issue-config.catalogue.changed') {
      if (!await this.access.can(actor, 'issue-config.manage', {}, client, 'read')) return [];
      return job.targets.flatMap<Configuration>(({configurationId: id, configuration, operation}) =>
        id && configuration && (operation === 'created' || operation === 'updated' || operation === 'deleted')
          ? [{kind: 'issue-configuration', id, configuration, operation}] : []);
    }
    if (job.event_type === 'customfields.context.changed' || job.event_type === 'customfields.configuration.changed' ||
        job.event_type === 'customfields.values.backfilled' ||
        job.event_type === 'customfields.definition.changed') {
      if (projectId
        ? !(await this.access.can(actor, 'customfields.manage', {projectId}, client, 'read'))
        : !(await this.access.can(actor, 'customfields.global', {}, client, 'read'))) return [];
      const scope = projectId ? {projectId} : {};
      if (job.event_type === 'customfields.values.backfilled')
        return job.targets.flatMap<FieldDefinition>(({fieldId:id}) => id
          ? [{kind:'custom-field-definition',id,operation:'backfilled',...scope}] : []);
      if (job.event_type === 'customfields.definition.changed')
        return job.targets.flatMap<FieldDefinition>(({fieldId: id, operation}) =>
          id && (operation === 'created' || operation === 'updated' || operation === 'deleted') ? [{kind:'custom-field-definition', id, operation, ...scope}] : []);
      if (job.event_type === 'customfields.context.changed')
        return job.targets.flatMap<FieldContext>(({contextId: id, fieldId, operation}) =>
          id && fieldId && (operation === 'created' || operation === 'updated' || operation === 'deleted') ? [{kind:'custom-field-context', id, fieldId, operation, ...scope}] : []);
      return job.targets.flatMap<FieldConfiguration>(({configurationId, schemeId, operation}) => {
        const id = configurationId ?? schemeId ?? projectId;
        return id && (operation === 'created' || operation === 'updated' || operation === 'deleted' || operation === 'assigned') ? [{kind:'custom-field-configuration', id, configurationId, schemeId, operation, ...scope}] : [];
      });
    }
    if (job.event_type === 'workflow.shared.changed' || job.event_type === 'permission-levels.scheme.changed') {
      const workflow = job.event_type === 'workflow.shared.changed';
      const action = projectId ? (workflow ? 'workflow.manage' : 'permissions.manage')
        : (workflow ? 'workflow.admin' : 'permission-levels.admin');
      if (projectId && !await this.access.can(actor, 'project.view', {projectId}, client, 'read')) return [];
      if (!await this.access.can(actor, action, projectId ? {projectId} : {}, client, 'read')) return [];
      return job.targets.flatMap<Extract<WebhookObject, {kind: 'configuration-scheme'}>>(({schemeId: id, operation}) => {
        const parsed = webhookSchemeOperationSchema.safeParse(operation);
        if (!id || !parsed.success) return [];
        return [{kind: 'configuration-scheme', id, configuration: workflow ? 'workflow' : 'issue-security',
          operation: parsed.data, ...(projectId && {projectId})}];
      });
    }
    if (!projectId || !await this.access.can(actor, 'project.view', {projectId}, client, 'read')) return [];
    if (job.event_type === 'projects.shortcut.changed') {
      return job.targets.flatMap(({shortcutId,operation}) => {
        const valid = projectCatalogueOperationSchema.safeParse(operation);
        return shortcutId && valid.success ? [{kind:'project-shortcut',id:shortcutId,projectId,operation:valid.data}] : [];
      });
    }
    if (job.event_type === 'links.changed') {
      if (!await this.access.can(actor, 'links.pages.view', {projectId}, client, 'read')) return [];
      return job.targets.flatMap(({linkId, operation, version}) =>
        linkId && version && (operation === 'created' || operation === 'updated' || operation === 'deleted')
          ? [{kind: 'external-page', id: linkId, projectId, operation, version}] : []);
    }
    if (job.event_type === 'issue-ops.template.changed') {
      if (!await this.access.can(actor, 'issue-ops.templates.manage', {projectId}, client, 'read')) return [];
      return job.targets.flatMap<Extract<WebhookObject,{kind:'issue-description-template'}>>(({typeId}) =>
        typeId ? [{kind:'issue-description-template',id:typeId,projectId}] : []);
    }
    if (job.event_type === 'issue-ops.bulk.archived') {
      if (!await this.access.can(actor, 'issue-ops.archive', {projectId}, client, 'read')) return [];
      return job.targets.flatMap<Extract<WebhookObject,{kind:'issue-archive-job'}>>(({jobId}) =>
        jobId ? [{kind:'issue-archive-job',id:jobId,projectId}] : []);
    }
    if (job.event_type === 'editor.settings.changed') return [await editorSettingsObject(client, projectId)];
    if (job.event_type === 'editor.templates.changed') return this.templates(client, projectId, job.targets);
    if (job.event_type === 'workflow.published') {
      return job.targets.flatMap<Extract<WebhookObject, {kind: 'workflow-publication'}>>(({version}) =>
        version ? [{kind: 'workflow-publication', id: projectId, projectId, version}] : []);
    }
    if (job.event_type === 'components.changed') {
      if (!await this.access.can(actor, 'components.view', {projectId}, client, 'read')) return [];
      return job.targets.flatMap<Extract<WebhookObject, {kind: 'component'}>>(({componentId, targetId, operation}) => {
        const parsed = componentOperationSchema.safeParse(operation);
        if (!parsed.success || (!componentId && parsed.data !== 'settings')) return [];
        return [{kind: 'component', id: componentId ?? projectId, projectId, operation: parsed.data, ...(targetId && {targetId})}];
      });
    }
    if (job.event_type === 'categories.changed') {
      if (!await this.access.can(actor, 'categories.view', {projectId}, client, 'read')) return [];
      return job.targets.flatMap<Extract<WebhookObject, {kind: 'issue-category'}>>(({categoryId, operation}) =>
        categoryId && (operation === 'created' || operation === 'updated' || operation === 'retired')
          ? [{kind: 'issue-category', id: categoryId, projectId, operation}] : []);
    }
    if (job.event_type === 'goals.changed' || job.event_type === 'goals.status.published' ||
      job.event_type === 'goals.status.updated' || job.event_type === 'goals.status.deleted') {
      if (!await this.access.can(actor, 'goals.view', {projectId}, client, 'read')) return [];
      return job.targets.flatMap<Extract<WebhookObject, {kind: 'goal' | 'status-update'}>>(({goalId, operation, updateId}) => {
        if (job.event_type !== 'goals.changed')
          return updateId ? [{kind: 'status-update', id: updateId, projectId, ...(goalId && {goalId})}] : [];
        return goalId && (operation === 'created' || operation === 'updated')
          ? [{kind: 'goal', id: goalId, projectId, operation}] : [];
      });
    }
    if (job.event_type === 'issue-config.project.changed') {
      if (!await this.access.can(actor, 'issue-config.project.manage', {projectId}, client, 'read')) return [];
      return job.targets.flatMap<ConfigurationAssignment>(({typeSchemeId, prioritySchemeId}) =>
        typeSchemeId && prioritySchemeId ? [{kind: 'issue-configuration-assignment', id: projectId, typeSchemeId, prioritySchemeId}] : []);
    }
    if (job.event_type==='policies.classification.changed') {
      if (!await this.access.can(actor,'issue.view',{projectId},client,'read')) return [];
      return (await client.query<Extract<WebhookObject,{kind:'project-classification'}>>(
        "SELECT 'project-classification' AS kind,id,classification FROM projects WHERE id=$1",[projectId])).rows;
    }
    if (job.event_type === 'report.saved.changed') {
      if (!await this.access.can(actor,'report.view',{projectId},client,'read')) return [];
      return job.targets.flatMap<Extract<WebhookObject,{kind:'saved-report'}>>(({reportId,operation}) => {
        const action = savedReportOperationSchema.safeParse(operation);
        return reportId && action.success ? [{kind:'saved-report',id:reportId,projectId,operation:action.data}] : [];
      });
    }
    if (job.event_type === 'releases.changed' || job.event_type === 'releases.assignments.changed') {
      return job.targets.flatMap<Extract<WebhookObject, {kind: 'release'}>>(({versionId, operation}) => {
        if (job.event_type === 'releases.assignments.changed')
          return [{kind: 'release', id: versionId ?? null, projectId, operation: 'assignments'}];
        const action = releaseOperationSchema.safeParse(operation);
        return versionId && action.success ? [{kind: 'release', id: versionId, projectId, operation: action.data}] : [];
      });
    }
    if (job.event_type.startsWith('project.') || job.event_type === 'issue-extras.project-property.changed' ||
      job.event_type === 'timeline.settings.changed') {
      return (await client.query<Extract<WebhookObject,{kind:'project'}>>(
        "SELECT 'project' AS kind,id,key,name,archived FROM projects WHERE id=$1", [projectId],
      )).rows;
    }
    if (!job.event_type.startsWith('sprint.') && !job.event_type.startsWith('board.')) return [];
    const objects: WebhookObject[] = [];
    for (const {boardId, sprintId, boardFilterId} of job.targets) {
      if (!boardId || !await canReadBoardEvent(this.access, actor, {boardId, projectId, boardFilterId},
        client, job.event_type === 'board.deleted')) continue;
      if (job.event_type.startsWith('board.')) {
        objects.push({kind: 'board', id: boardId, projectId});
      } else if (job.event_type === 'sprint.deleted' && sprintId) {
        objects.push({kind: 'sprint-deletion', id: sprintId, boardId, projectId});
      } else if (sprintId) {
        const {rows: [sprint]} = await client.query<Extract<WebhookObject,{kind:'sprint'}>>(
          `SELECT 'sprint' AS kind,id,$2::uuid AS "projectId",$3::uuid AS "boardId",name,goal,status,
            start_date::text AS "startDate",end_date::text AS "endDate" FROM board_sprints
            WHERE id=$1 AND deleted_at IS NULL AND (board_id IS NULL OR board_id=$3)`,
          [sprintId,projectId,boardId],
        );
        if (sprint) objects.push(sprint);
      }
    }
    return objects;
  }

  private async templates(client: PoolClient, projectId: string, targets: Target[]): Promise<TemplateObject[]> {
    const ids = [...new Set(targets.flatMap(({templateId}) => templateId ? [templateId] : []))];
    const {rows} = await client.query<Omit<TemplateObject, 'kind' | 'projectId' | 'deleted'>>(
      `SELECT id,name,items,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
         to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"
       FROM checklist_templates WHERE project_id=$1 AND id=ANY($2::uuid[])`, [projectId, ids],
    );
    const stored = new Map(rows.map(row => [row.id, row]));
    return ids.map(id => {
      const row = stored.get(id);
      return row ? {kind: 'checklistTemplate', projectId, deleted: false, ...row} : {kind: 'checklistTemplate', id, projectId, deleted: true};
    });
  }
}
