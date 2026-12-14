import {commentSourceAudiences,lockCommentSource,observedCommentSource,restrictedCompletion,type CommentSource} from './comment-policy';
import {eventChanges,type CapturedChange} from './event-changes';
import {approvalValues, projectFormAnswers, projectRestrictedWorklog} from './event-values';
import {bulkIssueApprovalRequests, bulkIssueCreations, bulkRankUpdates, bulkTaskEvents} from '../../core/issue-event-projection';
import {admittedAccount} from '../../core/selectable-people';
import {forwardRef,Inject, Injectable, Module,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {automationEventNames,formAutomationTriggers,developmentSignalSchema,projectFanoutEventNames,idSchema,webhookEventSchema,type Actor,type AutomationInput,type CommentVisibility,type DeliveredEvent,type WebhookObject} from '@taskcup/shared';
import {isDeepStrictEqual} from 'node:util';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database,EventBus,intersectReadScopes,visibleIssues} from '../../core';
import {acknowledgeApprovalRequest,deferApprovalRequests,resumeApprovalRequest,type ApprovalRequestAnchor} from '../../core/deferred-approval-request';
import {requireLiveMutationToken} from '../../core/token-admission';
import {developmentSignals,liveDevelopmentSignal,type DevelopmentSignal} from '../devops';
import {IssueActivity,IssueReader,featureModule as IssuesModule,readableCommentEvent} from '../issues';
import {QueryService,featureModule as QueryModule} from '../query';
import {WebhookProjection,featureModule as WebhooksModule, type PublicEventReference} from '../webhooks';
import {activeRuleOwner} from './owner';
import {parseAutomationCron} from './cron';
import {AutomationScheduler} from './scheduler';
import {AutomationManualController} from './manual';
import {patternMatch} from './smart';
import {insertEventRuns} from './event-runs';
import {activeTriggerInterest} from './trigger-interest';

type Trigger=AutomationInput['trigger'];
type Subject={projectId:string|null;issueId:string|null;initiatorId:string|null};
type Extension=(event:DeliveredEvent)=>Subject|null;
const extensions=new Map<string,{event:DeliveredEvent['type'];subject:Extension}>();
export function registerAutomationTrigger(name:string,event:DeliveredEvent['type'],subject:Extension) {
  if (!/^[a-z][a-z0-9_-]{0,30}\.[a-z][a-z0-9_.-]{0,60}$/.test(name) || extensions.has(name))
    throw Error('Invalid or duplicate automation trigger');
  extensions.set(name,{event,subject});
  return ()=>{if (extensions.get(name)?.subject===subject) extensions.delete(name);};
}
export function validateAutomationTrigger(trigger:Trigger,projectId:string|null) {
  if (trigger.kind==='scheduled' && !parseAutomationCron(trigger.cron)(new Date()))
    throw new ApiError(400,'INVALID_INPUT','Schedule has no future occurrence');
  if (trigger.kind==='extension' && !extensions.has(trigger.name))
    throw new ApiError(400,'INVALID_INPUT','Unknown automation trigger');
  if (trigger.kind==='events' && trigger.events.includes('issue.field.changed') && !trigger.fields?.length)
    throw new ApiError(400,'INVALID_INPUT','Choose the fields which trigger this rule');
  if (trigger.kind==='events' && trigger.boardId && !trigger.events.some(event=>event.startsWith('sprint.')))
    throw new ApiError(400,'INVALID_INPUT','Choose a sprint event to filter on a board');
  if (trigger.kind==='events' && trigger.namePattern &&
    !trigger.events.some(event=>event.startsWith('sprint.') || event.startsWith('releases.version.')))
    throw new ApiError(400,'INVALID_INPUT','Choose a sprint or version event to filter on a name');
  if (trigger.kind==='events') {
    if (!projectId && trigger.events.some(event=>formAutomationTriggers.some(name=>name===event)))
      throw new ApiError(400,'INVALID_INPUT','Form triggers require a project automation rule');
    if (trigger.formTemplateIds?.length && !trigger.events.includes('forms.submitted'))
      throw new ApiError(400,'INVALID_INPUT','Form templates filter submissions only');
  }
}
const domainEvents=new Set<string>(automationEventNames);
const projectFanout=new Set<string>(projectFanoutEventNames);
type Candidate={id:string;version:number;trigger:Trigger;actor_id:string;ownerId:string;projectIds:string[]|null;sysadmin:boolean};
type FormEvent={
  id:string;templateId:string;status:string;version?:number;
};
type ResolvedContext=Record<string,unknown> & {commentSource?:CommentSource;commentAudiences?:CommentVisibility[]};
type EventContext={event:string;projectId:string|null;published?:PublicEventReference;fields?:string[];writerXid?:string;actorId?:string;
  completionRunId?:string;form?:FormEvent;historyIds?:string[];matchFields?:string[];relatedIssueIds?:string[];commentId?:string;commentSource?:CommentSource;extension?:string;archived?:true;development?:DevelopmentSignal;
  privateWorklog?:{id:string;restriction:string;deleted:boolean}};
type Source={subject:Subject;names:string[];fields:string[];peers?:string[];commentId?:string;extension?:string;development?:DevelopmentSignal;
  form?:FormEvent;completedTemplateIds?:Set<string>;privateWorklog?:EventContext['privateWorklog']};

function sources(event:DeliveredEvent):Source[] {
  if (event.type==='devops.changed' || event.type==='vcs.lifecycle.changed') {
    return developmentSignals(event).map(development=>({
      subject:{projectId:development.projectId,issueId:development.issueId,initiatorId:null},
      names:development.names,fields:[],development,
    }));
  }
  const list:Source[]=[];
  if (event.type==='worklog.restricted.changed') {
    const {issueId,projectId,actorId,worklogId,restriction,operation}=event.payload;
    list.push({subject:{projectId,issueId,initiatorId:actorId},names:['worklog.'+operation],fields:[],
      privateWorklog:{id:worklogId,restriction,deleted:operation==='deleted'}});
  }
  if (domainEvents.has(event.type) && (event.type !== 'workflow.approval.completed' || event.payload.state !== 'cancelled') && !('audienceChanged' in event.payload && event.payload.audienceChanged)) {
    const payload=event.payload;
    const names:string[]=[event.type];
    if (event.type==='releases.changed') {
      const operation=event.payload.operation;
      if (operation==='create') names.push('releases.version.created');
      if (operation==='release' || operation==='kanbanRelease') names.push('releases.version.released');
      if (['create','update','release','unrelease','kanbanRelease'].includes(operation)) names.push('releases.version.updated');
    }
    const fields=event.type==='issue.updated'?event.payload.fields:[];
    if (fields.length) names.push('issue.field.changed');
    if (fields.includes('statusId')) names.push('issue.transitioned');
    if (fields.includes('assigneeId')) names.push('issue.assigned');
    if (fields.includes('projectId')) names.push('issue.moved');
    const form=event.type==='forms.submitted' || event.type==='forms.attached' || event.type==='forms.reopened'
      ? {id:event.payload.formId,templateId:event.payload.templateId,status:event.payload.status,
        version:event.type==='forms.submitted'?event.payload.formVersion:undefined}
      : undefined;
    const completedTemplateIds=event.type==='forms.submitted'?new Set(event.payload.completedTemplateIds):undefined;
    const projectId='projectId' in payload ? payload.projectId??null : null;
    const fanout=projectFanout.has(event.type) && 'projectIds' in payload && Array.isArray(payload.projectIds)
      ? [...new Set(payload.projectIds.filter((id):id is string=>typeof id==='string'))] : [];
    // Try the system projection first. The (rule, source) key admits one run even
    // when several affected projects are readable to the same rule.
    for (const target of [projectId,...fanout]) list.push({subject:{projectId:target,issueId:'issueId' in payload?payload.issueId??null:null,
      initiatorId:'actorId' in payload?payload.actorId??null:null},names,fields,form,completedTemplateIds,
      peers:event.type==='issue.link.added' || event.type==='issue.link.deleted' ? event.payload.relatedIssueIds??[] : undefined,
      commentId:'commentId' in payload && event.type!=='issue.comment.deleted'?payload.commentId:undefined});
  }
  for (const [name,spec] of extensions) {
    if (spec.event!==event.type) continue;
    const subject=spec.subject(event);
    if (subject) list.push({subject,names:[name],fields:[],extension:name,
      peers:event.type==='issue.link.added' || event.type==='issue.link.deleted' ? event.payload.relatedIssueIds??[] : undefined});
  }
  return list;
}

function match(rule:Trigger,source:Source,transition:{previous:string;next:string}|undefined) {
  if (rule.kind==='extension') return rule.name===source.extension?rule.name:undefined;
  if (rule.kind!=='events' || source.extension) return;
  // A multiple-event trigger enqueues once even if an update satisfies several selections.
  return rule.events.find(name=>{
    if (!source.names.includes(name)) return false;
    if (name==='issue.field.changed') return rule.fields?.some(f=>source.fields.includes(f));
    if (name==='issue.transitioned') return source.fields.includes('statusId') &&
      (!rule.from || transition?.previous===rule.from) && (!rule.to || transition?.next===rule.to);
    if (name==='issue.assigned') return source.fields.includes('assigneeId');
    if (name==='forms.submitted' && rule.formTemplateIds?.length) {
      const selected=rule.formTemplateIds;
      return source.form && selected.includes(source.form.templateId) &&
        (selected.length===1 || selected.every(id=>source.completedTemplateIds?.has(id)));
    }
    return true;
  });
}

type AutomationAnchor={event:DeliveredEvent;sourceId:string;capture?:CapturedChange};

@Injectable()
export class AutomationEvents implements OnModuleInit,OnModuleDestroy {
  private unsubscribe?:()=>void;
  constructor(@Inject(Database) private readonly db:Database,@Inject(EventBus) private readonly bus:EventBus,
    @Inject(forwardRef(()=>WebhookProjection)) private readonly projection:WebhookProjection,
    @Inject(AccessService) private readonly access:AccessService,@Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(IssueActivity) private readonly activity:IssueActivity,@Inject(QueryService) private readonly queries:QueryService) {}
  onModuleInit() {
    this.unsubscribe=this.bus.subscribe((e,signal)=>this.enqueue(e,signal),{
      name:'automation.triggers',mode:'durable',fromBeginning:true,
      batch:{size:64,handle:(events,signal)=>this.enqueueWindow(events,signal)},
    });
  }
  onModuleDestroy(){this.unsubscribe?.();}

  private async enqueueWindow(events:readonly DeliveredEvent[],signal:AbortSignal) {
    const pending=events.map(event=>({event,subjects:ordinaryTriggerSources(event)}));
    const isConfigured=await activeTriggerInterest(this.db.pool,pending.flatMap(({subjects})=>subjects??[]));
    for (const {event,subjects} of pending) {
      signal.throwIfAborted();
      if (!subjects) await this.enqueue(event,signal);
      else await this.enqueueOne(event,event.id,signal,undefined,subjects.filter(isConfigured));
    }
  }

  async enqueue(event:DeliveredEvent,signal?:AbortSignal) {
    if (event.type==='workflow.approval.reconciled' && event.payload.readyRoundId) {
      const {readyRoundId:approvalId}=event.payload;
      const anchor=await resumeApprovalRequest(this.db.pool,'automation',approvalId);
      if (!anchor) return;
      await this.enqueueOne(anchor.event,anchor.sourceId,signal,anchor.capture);
      signal?.throwIfAborted();
      await acknowledgeApprovalRequest(this.db.pool,'automation',approvalId);
      return;
    }
    if (event.type==='bulk.completed') {
      const {projectIds,taskId}=event.payload;
      const configured=await this.db.pool.query(`SELECT FROM automation_rules
        WHERE enabled AND NOT deleted AND (project_ids IS NULL OR project_ids && $1::uuid[])
          AND trigger->>'kind' IN ('events','extension') LIMIT 1`,[projectIds]);
      if (!configured.rowCount) return;
      const projected=await bulkTaskEvents(this.db.pool,event);
      await this.enqueueBatch(projected.map(({event:captured,...scope})=>
        ({event:captured,sourceId:event.id,capture:{taskId,...scope}})),signal);
    }
    if (event.type==='issue-ops.bulk.created' || event.type==='rest.bulk.created') {
      const projectIds = event.type === 'rest.bulk.created' ? event.payload.projectIds : [event.payload.projectId];
      const names=(type: DeliveredEvent['type'])=>[...extensions].flatMap(([name,spec])=>spec.event===type?[name]:[]);
      const {rows:[configured]}=await this.db.pool.query<{creation: boolean; approval: boolean}>(`
        SELECT bool_or((trigger->>'kind'='events' AND (trigger->'events') ? 'issue.created')
          OR (trigger->>'kind'='extension' AND trigger->>'name'=ANY($2::text[]))) AS creation,
          bool_or((trigger->>'kind'='events' AND (trigger->'events') ? 'workflow.approval.required')
          OR (trigger->>'kind'='extension' AND trigger->>'name'=ANY($3::text[]))) AS approval
        FROM automation_rules WHERE enabled AND NOT deleted AND (project_ids IS NULL OR project_ids && $1::uuid[])`,
      [projectIds,names('issue.created'),names('workflow.approval.required')]);
      if (configured?.creation)
        for (const created of bulkIssueCreations(event)) await this.enqueueOne(created,event.id,signal);
      if (configured?.approval)
        await this.enqueueBatch(bulkIssueApprovalRequests(event).map(approval=>({event:approval,sourceId:event.id})),signal);
    } else if (event.type==='rest.rank.changed') {
      const names = [...extensions].flatMap(([name,spec]) => spec.event==='issue.updated' ? [name] : []);
      const configured = await this.db.pool.query(`SELECT FROM automation_rules
        WHERE enabled AND NOT deleted AND (project_ids IS NULL OR $1=ANY(project_ids)) AND (
          (trigger->>'kind'='events' AND (trigger->'events') ?| ARRAY['issue.updated','issue.field.changed'])
          OR (trigger->>'kind'='extension' AND trigger->>'name'=ANY($2::text[]))) LIMIT 1`,[event.payload.projectId,names]);
      if (configured.rowCount)
        for (const updated of bulkRankUpdates(event)) await this.enqueueOne(updated,event.id,signal);
    }
    await this.enqueueBatch([{event,sourceId:event.id}],signal);
  }

  private async enqueueBatch(anchors: AutomationAnchor[],signal?:AbortSignal) {
    signal?.throwIfAborted();
    const requests=anchors.filter((anchor):anchor is ApprovalRequestAnchor=>anchor.event.type==='workflow.approval.required');
    const waiting=requests.length ? await this.db.transaction(({client})=>deferApprovalRequests(client,'automation',requests)) : undefined;
    for (const {event,sourceId,capture} of anchors)
      if (!waiting?.has(event.id)) await this.enqueueOne(event,sourceId,signal,capture);
  }

  private async enqueueOne(event:DeliveredEvent,sourceId:string,signal?:AbortSignal,capture?:CapturedChange,subjects=sources(event)) {
    if (event.type==='devops.changed' || event.type==='vcs.lifecycle.changed') {
      const names = [...new Set(subjects.flatMap(source=>source.names))];
      if (!names.length) return;
      const {rows} = await this.db.pool.query<{name:string}>(`
        SELECT DISTINCT selected.name FROM automation_rules r
        CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(r.trigger->'events','[]')) selected(name)
        WHERE r.enabled AND NOT r.deleted AND (r.project_ids IS NULL OR $1=ANY(r.project_ids))
          AND r.trigger->>'kind'='events' AND selected.name=ANY($2::text[])`,[event.payload.projectId,names]);
      const active = new Set(rows.map(row=>row.name));
      subjects = subjects.filter(source=>source.names.some(name=>active.has(name)));
    }
    for (const source of subjects) {
      signal?.throwIfAborted();
      await this.db.transaction(async tx=>{
        const {client}=tx;
        const {projectId,issueId,initiatorId}=source.subject;
        const {rows:[anchor]}=await client.query<{xid:string;at:string;position:string;parent_depth:number|null}>(`SELECT
          coalesce($2::xid8,e.writer_xid)::text AS xid,e.created_at::text AS at,e.position,origin.parent_depth
          FROM outbox_events e CROSS JOIN LATERAL (
            SELECT max(chain_depth) AS parent_depth,bool_or(code='AUTOMATION_CHAIN_LIMIT') AS terminal
            FROM (
              SELECT chain_depth,code FROM automation_runs WHERE writer_xid=coalesce($2::xid8,e.writer_xid)
              UNION ALL SELECT chain_depth,NULL FROM automation_run_commits WHERE writer_xid=coalesce($2::xid8,e.writer_xid)
            ) executions
          ) origin WHERE e.id=$1 AND origin.terminal IS NOT TRUE`,[sourceId,capture?.writerXid ?? null]);
        if (!anchor) return;
        const depth=anchor.parent_depth===null?1:Math.max(1,anchor.parent_depth)+1;
        await this.access.lockPermissionChanges(client,'shared');
        const {rows}=await client.query<Candidate>(`SELECT r.id,r.version,r.actor_id,r.trigger,u.sysadmin,r.owner_id AS "ownerId",r.project_ids AS "projectIds" FROM automation_rules r
          JOIN users u ON u.id=r.actor_id AND ${admittedAccount('u')} WHERE enabled AND NOT deleted AND activated_at<=$1 AND (project_ids IS NULL OR $2=ANY(project_ids))
          AND ($4::boolean OR r.allow_rule_trigger)
          AND ${source.extension?"trigger->>'kind'='extension' AND trigger->>'name'=$3":"trigger->>'kind'='events' AND (trigger->'events') ?| $3"}
          ORDER BY r.id FOR NO KEY UPDATE OF r FOR SHARE OF u`,[anchor.at,projectId,source.extension??source.names,anchor.parent_depth===null]);
        if (!rows.length) return;
        const changes=await eventChanges(client,anchor.xid,anchor.position,source,capture);
        const transition=changes.find(change=>change.field==='statusId');
        const payload=event.payload;
        const commentSource:CommentSource|undefined='commentId' in payload && 'issueId' in payload && payload.issueId ? {
          issueId:payload.issueId,commentId:payload.commentId,event:event.type,commentAccess:payload.commentAccess,
          commentNextAccess:'commentNextAccess' in payload ? payload.commentNextAccess : undefined,
        } : undefined;
        const completionRunId=event.type==='automation.run.finished'?event.payload.runId:undefined;
        if (completionRunId && await restrictedCompletion(client,completionRunId,false)) return;
        const reference:EventContext={
          event:source.extension??event.type,projectId,privateWorklog:source.privateWorklog,
          ...(!source.extension && !source.development && webhookEventSchema.safeParse(event.type).success &&
            {published:await this.publicReference(client,event,projectId,sourceId,issueId,capture)}),
          ...(source.development && {development:source.development}),
          ...(source.fields.length && {fields:source.fields,writerXid:anchor.xid,actorId:initiatorId??undefined,
            historyIds:changes.map(change=>change.id)}),
          ...(event.type==='issue.updated' && event.payload.archived && {archived:true as const}),
          ...(source.extension && {extension:source.extension}),...(source.peers && {relatedIssueIds:source.peers}),
          ...(source.commentId && {commentId:source.commentId}),...(commentSource && {commentSource}),
          ...(source.form && {form:source.form}),...(completionRunId && {completionRunId}),
        };
        const views=new Map<string,ResolvedContext|null>();
        const jobs=[];
        for (const rule of rows) {
          let matched=match(rule.trigger,source,transition);
          if (!matched) continue;
          const owner=await activeRuleOwner(tx,this.access,rule);
          if (!owner) continue;
          const key=rule.actor_id+'/'+owner.id+'/'+(source.development ? matched : '');
          if (!views.has(key)) {
            const actor={id:rule.actor_id,sysadmin:rule.sysadmin,sessionId:''};
            views.set(key,await this.context(actor,issueId,source.development ? {...reference,event:matched} : reference,initiatorId,client,owner,[],false,{value:undefined}));
          }
          const view=views.get(key);
          if (!view) {
            if (!commentSource || rule.actor_id===owner.id) continue;
            const ownerKey=owner.id+'/'+owner.id+'/';
            if (!views.has(ownerKey))
              views.set(ownerKey,await this.context(owner,issueId,reference,initiatorId,client,owner,[],false,{value:undefined}));
            const ownerView=views.get(ownerKey);
            if (ownerView?.commentAudiences?.length) jobs.push({id:rule.id,version:rule.version,skipped:true as const,
              context:{commentSource:ownerView.commentSource}});
            continue;
          }
          if (source.fields.length) {
            const fields=Object.keys(view.changelog??{});
            matched=match(rule.trigger,{...source,fields},transition);
            if (!matched) continue;
          }
          const sprintTrigger=matched.startsWith('sprint.');
          if (rule.trigger.kind==='events' && (sprintTrigger || matched.startsWith('releases.version.'))) {
            const object=(sprintTrigger?view.sprint:view.version) as {name:string;boardId?:string}|undefined;
            if ((sprintTrigger && rule.trigger.boardId && object?.boardId!==rule.trigger.boardId) ||
              (rule.trigger.namePattern && (!object || !(await patternMatch(tx,object.name,rule.trigger.namePattern))))) continue;
          }
          const matchFields=matched==='issue.field.changed' && rule.trigger.kind==='events'?rule.trigger.fields:undefined;
          jobs.push({id:rule.id,version:rule.version,context:{...reference,event:matched,matchFields,
            ...(view.commentSource && {commentSource:view.commentSource})}});
        }
        if (jobs.length) await insertEventRuns(tx,jobs,'event:'+event.id+(source.development ? ':'+issueId : ''),
          depth,projectId,issueId,initiatorId,source.privateWorklog?.restriction??null);
        signal?.throwIfAborted();
      });
    }
  }

  private publicReference(client:PoolClient,event:DeliveredEvent,projectId:string|null,sourceId:string,issueId:string|null,
    capture?:CapturedChange) {
    if (event.type==='bulk.completed') return this.projection.bulkReference(client,event.payload.taskId,projectId);
    if (capture) return this.projection.capturedReference(client,event,projectId,capture.writerXid);
    return this.projection.reference(client,sourceId,projectId,sourceId===event.id ? undefined : issueId!,
      event.type === 'workflow.approval.required' ? event.type : undefined);
  }

  // Queues persist event references. Resolve template data with the actor's and owner's current visibility when executing.
  async context(actor:Actor,issueId:string|null,context:Record<string,unknown>,initiatorId:string|null,client:PoolClient,owner:Actor=actor,
    removedIssues:readonly string[]=[],executing=false,
    prepared?:{value:Awaited<ReturnType<typeof approvalValues>>}):
    Promise<ResolvedContext|null> {
    const ownDeletion=issueId!==null && removedIssues.includes(issueId);
    if (context.event==='manual') {
      if (!issueId || !initiatorId) return null;
      const {rows:[requester]}=await client.query<Actor & {projectId:string;deleted:boolean}>(`SELECT u.id,u.sysadmin,'' AS "sessionId",
        i.project_id AS "projectId",i.deleted_at IS NOT NULL AS deleted FROM users u CROSS JOIN issues i
        WHERE u.id=$1 AND ${admittedAccount('u')} AND i.id=$2 AND (i.deleted_at IS NULL OR $3)`,[initiatorId,issueId,ownDeletion]);
      if (!requester) return null;
      requester.token=context.token as Actor['token'];
      try {await requireLiveMutationToken(client,requester,requester.projectId);}
      catch(error) {if (error instanceof ApiError && error.getStatus()===401) return null; throw error;}
      for (const person of actor.id===owner.id?[actor]:[actor,owner])
        if (!await this.reader.canRead(person,issueId,requester.projectId,requester.deleted,client)) return null;
      if (!await this.access.can(requester,'automation.run',{issueId,projectId:requester.projectId,inactive:requester.deleted?true:undefined},client)
        || !await this.reader.canRead(requester,issueId,requester.projectId,requester.deleted,client)) return null;
      return {event:'manual',inputs:context.inputs};
    }
    if (context.event==='scheduled') {
      if (issueId && typeof context.tql==='string') {
        if (ownDeletion) {
          for (const person of actor.id===owner.id?[actor]:[actor,owner])
            if (!await this.reader.canRead(person,issueId,null,true,client)) return null;
        } else if (!(await this.queries.matchingIssues(client,actor,context.tql,null,issueId,1,owner)).length) return null;
      }
      return {event:'scheduled'};
    }
    if (context.event==='webhook') {
      const readers=owner.id===actor.id?[actor]:[actor,owner];
      if (issueId && !(await this.reader.canRead(actor,issueId,null,ownDeletion,client) &&
        (readers.length===1 || await this.reader.canRead(owner,issueId,null,ownDeletion,client)))) return null;
      return {event:'webhook',webhookData:context.webhookData};
    }
    const src=context as EventContext;
    if (src.extension && !extensions.has(src.extension)) return null;
    const completionRunId=src.completionRunId ?? (src.published?.event_type==='automation.run.finished'?src.published.targets[0]?.runId:undefined);
    if (executing && completionRunId && await restrictedCompletion(client,completionRunId,true)) return null;
    const commentId=src.commentSource?.commentId ?? src.commentId;
    const source:CommentSource|undefined=src.commentSource ?? (issueId && commentId ? {issueId,commentId,event:src.event} : undefined);
    const currentCommentId=source?.event==='issue.comment.deleted' ? undefined : commentId;
    if (executing && issueId && commentId) await lockCommentSource(client,issueId,commentId);
    const readers=owner.id===actor.id?[actor]:[actor,owner];
    const projected:WebhookObject[][]=[];
    for (const person of readers) if (src.published) {
      const objects=await this.projection.visibleObjects(client,person,src.published,undefined,undefined,removedIssues);
      if (!objects.length) return null;
      projected.push(objects);
    }
    if (!src.projectId) return src.published && !issueId ? {event:src.event} : null;
    if (!idSchema.safeParse(src.projectId).success) return null;
    if (src.development) {
      if (!issueId || src.development.issueId!==issueId || src.development.projectId!==src.projectId) return null;
      for (const person of readers) {
        const scope = {projectId:src.projectId};
        if (!await this.access.can(person,'vcs.view',scope,client,'read') ||
            (src.development.securityOnly && !await this.access.can(person,'devops.security',scope,client,'read'))) return null;
      }
      if (src.event!=='devops.changed') {
        const name=developmentSignalSchema.safeParse(src.event);
        if (!name.success || !await liveDevelopmentSignal(client,src.development,name.data)) return null;
      }
    }
    if (src.fields?.length && !src.actorId) return null;
    if (src.relatedIssueIds) {
      const deleted=src.event==='issue.link.deleted';
      const inactive=deleted || removedIssues.length>0;
      const left=visibleIssues(this.access,actor,inactive);
      const visible=actor.id===owner.id?left:intersectReadScopes(left,visibleIssues(this.access,owner,inactive));
      const active=inactive && !deleted ? `AND ((v.deleted_at IS NULL AND v.archived_at IS NULL) OR v.id=ANY($${visible.values.length+2}::uuid[]))` : '';
      const peers=await client.query(`SELECT FROM (${visible.sql}) v WHERE v.id=ANY($${visible.values.length+1}::uuid[]) ${active} LIMIT 1`,
        [...visible.values,src.relatedIssueIds,...(active?[removedIssues]:[])]);
      if (!peers.rowCount) return null;
    }
    let comment;
    let currentAudience:CommentVisibility|undefined;
    for (const person of readers) {
      if (issueId ? !await this.reader.canRead(person,issueId,src.projectId,ownDeletion || src.event==='issue.deleted',client,!!src.archived)
        : !await this.access.can(person,'project.view',{projectId:src.projectId},client)) return null;
      if (source) {
        if (source.issueId!==issueId || !await readableCommentEvent(client,person.id,source.issueId,source.commentId,
          source.commentAccess,source.event==='issue.comment.deleted',source.commentNextAccess,source.commentRunAccess)) return null;
      }
      if (currentCommentId) {
        if (!issueId) return null;
        const [row]=await this.activity.notificationComments(person,[{issueId,id:currentCommentId}],client,ownDeletion);
        if (!row) return null;
        if (currentAudience && !isDeepStrictEqual(currentAudience,row.visibility)) return null;
        currentAudience=row.visibility;
        if (!src.commentId) continue;
        const current={id:row.id,body:row.body,author:{id:row.authorId,accountId:row.authorId,name:row.author.name,displayName:row.author.name},
          created:row.createdAt,updated:row.editedAt??row.createdAt};
        if (comment && !isDeepStrictEqual(comment,current)) return null;
        comment=current;
      }
    }
    const commentAudiences=await commentSourceAudiences(client,source,currentAudience);
    if (!commentAudiences) return null;
    let form:FormEvent|undefined;
    let forms:unknown[]|undefined;
    if (src.form) {
      if (!issueId) return null;
      for (const person of readers)
        if (!await this.access.can(person,'forms.read',{projectId:src.projectId,issueId},client,'read')) return null;
      form=src.form;
      if (src.event==='forms.submitted') {
        forms = await projectFormAnswers(this.db,client,readers,src.projectId,issueId,form);
      }
    }
    let changelog:Record<string,{from:unknown;to:unknown}>|undefined;
    if (issueId && src.fields?.length && src.writerXid && src.actorId) {
      const change=[{issueId,writerXid:src.writerXid,actorId:src.actorId,fields:src.fields}];
      let history=await this.activity.notificationHistory(actor,change,client);
      if (owner.id!==actor.id) {
        const ownerHistory=await this.activity.notificationHistory(owner,change,client);
        const allowed=new Map(ownerHistory.map(row=>[row.id,row]));
        history=history.filter(row=>{
          const other=allowed.get(row.id);
          return other && isDeepStrictEqual(row.before,other.before) && isDeepStrictEqual(row.after,other.after);
        });
      }
      const ids=src.historyIds&&new Set(src.historyIds);
      const rows=ids?history.filter(row=>ids.has(row.id)):history;
      if (!rows.length || (src.matchFields && !rows.some(r=>src.matchFields!.includes(r.field)))) return null;
      const changes=[];
      for (const row of rows) {
        let before=row.before;
        if (row.field==='projectId' && typeof before==='string' && idSchema.safeParse(before).success &&
          (!await this.access.can(actor,'project.view',{projectId:before},client) ||
            (owner.id!==actor.id && !await this.access.can(owner,'project.view',{projectId:before},client)))) before=null;
        changes.push([row.field,{from:before,to:row.field==='projectId'?src.projectId:row.after}]);
      }
      changelog=Object.fromEntries(changes);
    }
    const values:Record<string,unknown>={};
    if (src.privateWorklog) {
      const worklog = await projectRestrictedWorklog(client,readers,src.projectId,issueId,src.privateWorklog);
      if (!worklog) return null;
      values.worklog = worklog;
    }
    const objects=projected[0]??[];
    const common=projected.length<2?objects:objects.filter(object=>projected[1]!.some(peer=>isDeepStrictEqual(object,peer)));
    const sprint=common.find(object=>object.kind==='sprint');
    if(sprint) {
      const {id,name,goal,status,boardId,startDate,endDate}=sprint;
      values.sprint={id,name,goal,status,boardId,startDate,endDate};
    }
    const project=common.find(object=>object.kind==='project');
    if(project) {
      const {id,key,name,archived}=project;
      values.project={id,key,name,archived};
    }
    const release=common.find(object=>object.kind==='release');
    if(release?.id && release.operation!=='assignments') {
      const {rows:[version]}=await client.query(`SELECT id,name,description,released,archived,
        start_date::text AS "startDate",release_date::text AS "releaseDate" FROM release_versions WHERE id=$1 AND project_id=$2`,
        [release.id,src.projectId]);
      if(version) values.version={...version,operation:release.operation};
    }
    const logged=common.find(object=>object.kind==='issue' && object.worklog);
    if(logged?.kind==='issue' && logged.worklog) {
      const {id,seconds,startedAt}=logged.worklog;
      values.worklog={id,timeSpentSeconds:seconds,started:startedAt,startedAt};
    }
    const approval = prepared ? prepared.value : issueId && await this.approvalValues(client,src,issueId,initiatorId);
    const observed=observedCommentSource(source,currentAudience,src.projectId);
    return {event:src.event,...(observed && {commentSource:observed}),...(approval && {approval}),...values,...(form && {form}),...(forms && {forms}),...(comment && {commentId:comment.id,comment}),...(changelog && {changelog}),
      ...(commentAudiences.length && {commentAudiences})};

  }

  approvalValues(client:PoolClient,context:Record<string,unknown>,issueId:string,initiatorId:string|null) {
    return approvalValues(client,context as EventContext,issueId,initiatorId);
  }
}

function ordinaryTriggerSources(event:DeliveredEvent) {
  switch (event.type) {
    case 'workflow.approval.required':
    case 'workflow.approval.reconciled':
    case 'bulk.completed':
    case 'issue-ops.bulk.created':
    case 'rest.bulk.created':
    case 'rest.rank.changed': return;
    default: return sources(event);
  }
}

@Module({imports:[IssuesModule,QueryModule,forwardRef(()=>WebhooksModule)],providers:[AutomationEvents,AutomationScheduler],controllers:[AutomationManualController],
  exports:[AutomationEvents]})
export class AutomationTriggersModule {}
