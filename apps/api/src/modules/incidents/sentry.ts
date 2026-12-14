import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {AccessService,ApiError,Database,EventBus} from '../../core';
import {bulkTaskEvents} from '../../core/issue-event-projection';
import {siteOutbound} from '../../core/outbound';
import type {DeliveredEvent} from '@taskcup/shared';
import {z} from 'zod';
import {EcosystemJobs,type EcosystemJob} from '../ecosystem-jobs';
import {notifyIntegrationAdmins} from '../notifications';
import {SecretStore} from '../secrets';
import {IncidentConnections,sentryApiSecret} from './connections';

type Target={
  id:string;external_id:string;receipt_number:string;delivery_revision:number;actor_id:string|null;
  sentry_base_url:string;sentry_organization:string;state:'open'|'resolved';assignee:string|null;
};

const kind='incidents.sentry-status';
const assignmentKind='incidents.sentry-assignee';
const commentKind='incidents.sentry-comment';
const noteSchema=z.object({
  id:z.string().regex(/^\d{1,30}$/),
  commentId:z.string().regex(/^\d{1,30}$/).nullish(),
  data:z.object({text:z.string().optional()}).optional(),
});
type NoteTarget=Target & {body:string|null;remote_id:string|null;body_version:number|null;exported_version:number|null;origin:string|null};
const sentryIssueEndpoint=(target:Target)=>target.sentry_base_url+'/api/0/organizations/'+
  encodeURIComponent(target.sentry_organization)+'/issues/'+encodeURIComponent(target.external_id)+'/';
const desiredState=`CASE WHEN i.status_id=c.resolved_status_id OR s.category='done' THEN 'resolved' ELSE 'open' END`;

@Injectable()
export class SentryStatus implements OnModuleInit,OnModuleDestroy {
  private unsubscribe?:()=>void;
  private readonly outbound:ReturnType<typeof siteOutbound>;

  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(EventBus) private readonly events:EventBus,
    @Inject(EcosystemJobs) private readonly jobs:EcosystemJobs,
    @Inject(IncidentConnections) private readonly connections:IncidentConnections,
    @Inject(SecretStore) private readonly secrets:SecretStore,
  ) {this.outbound=siteOutbound(db.pool);}

  onModuleInit() {
    this.jobs.register(kind,(job,signal)=>this.send(job,signal));
    this.jobs.register(assignmentKind,(job,signal)=>this.send(job,signal,true));
    this.jobs.register(commentKind,(job,signal)=>this.sendComment(job,signal));
    this.unsubscribe=this.events.subscribe((event,signal)=>this.admit(event,signal),
      {mode:'durable',name:'incidents.sentry-status'});
  }

  onModuleDestroy() {this.unsubscribe?.();}

  private async admit(event:DeliveredEvent,signal:AbortSignal) {
    if (event.type==='issue.commented' || event.type==='issue.comment.edited' || event.type==='issue.comment.deleted') {
      return this.admitComment(event,signal);
    }
    if (event.type==='bulk.completed') {
      if (!['transition','edit','move'].includes(event.payload.kind)) return;
      for (const {event:projected} of await bulkTaskEvents(this.db.pool,event))
        if (projected.type==='issue.updated') await this.admit(projected,signal);
      return;
    }
    if (event.type!=='issue.updated') return;
    const status=event.payload.fields.includes('statusId');
    const assignee=event.payload.fields.includes('assigneeId');
    if (!status && !assignee) return;
    signal.throwIfAborted();
    const {projectId,issueId}=event.payload;
    const linked=await this.db.pool.query(`
      SELECT FROM incident_records r JOIN incident_connections c ON c.id=r.connection_id
      WHERE r.issue_id=$1 AND c.project_id=$2 AND c.enabled AND c.sentry_organization IS NOT NULL
        AND NOT c.sentry_reconnect_required AND ($3::boolean OR c.actor_id IS DISTINCT FROM $4::uuid)
        AND EXISTS(SELECT FROM integration_secrets s WHERE s.namespace='incidents.sentry-api' AND s.reference=c.id::text)
      LIMIT 1`,[issueId,projectId,status,event.payload.actorId??null]);
    if (!linked.rowCount) return;
    await this.db.transaction(async tx=>{
      if (status) await this.jobs.enqueue(tx,projectId,kind,issueId,event.id);
      if (assignee && !event.payload.actorId) return;
      if (assignee && (await tx.client.query(`SELECT FROM incident_records r JOIN incident_connections c ON c.id=r.connection_id
        WHERE r.issue_id=$1 AND c.project_id=$2 AND c.actor_id IS DISTINCT FROM $3 LIMIT 1`,
      [issueId,projectId,event.payload.actorId])).rowCount)
        await this.jobs.enqueue(tx,projectId,assignmentKind,issueId,event.id);
    });
  }

  private async admitComment(event:Extract<DeliveredEvent,{type:'issue.commented'|'issue.comment.edited'|'issue.comment.deleted'}>,
    signal:AbortSignal) {
    const {projectId,issueId,commentId}=event.payload;
    if (event.payload.commentAccess || ('commentNextAccess' in event.payload && event.payload.commentNextAccess)) return;
    signal.throwIfAborted();
    const linked=await this.db.pool.query(`
      SELECT FROM incident_records r JOIN incident_connections c ON c.id=r.connection_id
      WHERE r.issue_id=$1 AND c.project_id=$2 AND c.enabled AND NOT c.sentry_reconnect_required AND c.sentry_organization IS NOT NULL
        AND EXISTS(SELECT FROM integration_secrets s WHERE s.namespace='incidents.sentry-api' AND s.reference=c.id::text)
        AND NOT EXISTS(SELECT FROM incident_sentry_comments link WHERE link.connection_id=c.id AND link.external_id=r.external_id
          AND link.comment_id=$3 AND link.origin='sentry') LIMIT 1`,[issueId,projectId,commentId]);
    if (linked.rowCount) await this.db.transaction(tx=>this.jobs.enqueue(tx,projectId,commentKind,commentId,event.id));
  }

  private async sendComment({projectId,subjectId,attempts}:EcosystemJob,signal:AbortSignal) {
    const {rows}=await this.db.pool.query<NoteTarget & {issue_id:string}>(`
      WITH source AS MATERIALIZED (
        SELECT issue_id,body,body_version FROM issue_comments WHERE id=$1 AND visibility_kind='public'
        UNION ALL SELECT issue_id,NULL,NULL FROM query_comment_activity WHERE comment_id=$1 AND kind='deleted'
      )
      SELECT r.issue_id,c.id,r.external_id,r.receipt_number,c.delivery_revision,c.actor_id,c.sentry_base_url,c.sentry_organization,
        r.state,NULL AS assignee,source.body,source.body_version,link.remote_id,link.origin,link.exported_version
      FROM source JOIN incident_records r ON r.issue_id=source.issue_id JOIN incident_connections c ON c.id=r.connection_id
      JOIN issues i ON i.id=r.issue_id AND i.project_id=c.project_id
      LEFT JOIN incident_sentry_comments link ON link.connection_id=c.id AND link.external_id=r.external_id AND link.comment_id=$1
      WHERE c.project_id=$2 AND c.enabled AND NOT c.sentry_reconnect_required AND c.sentry_organization IS NOT NULL
        AND i.security_level_id IS NULL AND i.deleted_at IS NULL AND i.archived_at IS NULL
        AND (link.origin IS NULL OR link.origin='taskcup')
        AND (CASE WHEN source.body_version IS NULL THEN link.origin='taskcup'
          ELSE source.body_version>coalesce(link.exported_version,0) END)`,[subjectId,projectId]);
    for (const target of rows) await this.exportNote(projectId,subjectId,target,attempts,signal);
  }

  private async exportNote(projectId:string,commentId:string,target:NoteTarget&{issue_id:string},attempts:number,signal:AbortSignal) {
    const endpoint=sentryIssueEndpoint(target)+'notes/';
    const token=await this.db.transaction(async ({client})=>{
      await this.access.lockPermissionChanges(client,'shared');
      const current=await client.query(`
        SELECT FROM incident_connections c JOIN incident_records r ON r.connection_id=c.id AND r.external_id=$3
        JOIN issues i ON i.id=r.issue_id AND i.project_id=c.project_id
        WHERE c.id=$1 AND c.delivery_revision=$2 AND c.enabled AND NOT c.sentry_reconnect_required
          AND i.id=$4 AND i.security_level_id IS NULL AND i.deleted_at IS NULL AND i.archived_at IS NULL
          AND (SELECT body_version FROM issue_comments WHERE id=$5 AND issue_id=i.id AND visibility_kind='public') IS NOT DISTINCT FROM $6
        FOR SHARE OF c`,[target.id,target.delivery_revision,target.external_id,target.issue_id,commentId,target.body_version]);
      if (!current.rowCount) return;
      const actor=await this.connections.actor(client,target.actor_id,projectId,true).catch((error:unknown)=>{
        if (error instanceof ApiError && error.getStatus()===404) return;
        throw error;
      });
      if (!actor || !await this.access.can(actor,'issue.view',{projectId,issueId:target.issue_id},client,'read')) return;
      const credential=await this.secrets.read(client,sentryApiSecret(target.id));
      if (credential && target.body!==null)
        await client.query(`INSERT INTO incident_sentry_comments(connection_id,external_id,comment_id,origin)
          VALUES($1,$2,$3,'taskcup') ON CONFLICT DO NOTHING`,[target.id,target.external_id,commentId]);
      return credential;
    });
    if (!token) return;
    const headers={authorization:'Bearer '+token,'content-type':'application/json'};
    const marker='\n\n[Taskcup '+commentId+']';
    let remoteId=target.remote_id;
    if (!remoteId && (target.origin || attempts>1)) {
      const recovered=await this.recoverNote(endpoint,headers,marker,projectId,target,signal);
      if (recovered===undefined) return;
      remoteId=recovered;
    }
    if (target.body===null) {
      if (remoteId) {
        const removed=await this.outbound.request(endpoint+encodeURIComponent(remoteId)+'/',{method:'DELETE',headers,signal});
        if (removed.status!==404 && !await this.acceptReply(removed.status,projectId,target)) return;
      }
      await this.db.pool.query(`DELETE FROM incident_sentry_comments WHERE connection_id=$1 AND external_id=$2
        AND comment_id=$3 AND origin='taskcup'`,[target.id,target.external_id,commentId]);
      return;
    }
    const destination=remoteId?endpoint+encodeURIComponent(remoteId)+'/':endpoint;
    const posted=await this.outbound.request(destination,{method:remoteId?'PUT':'POST',headers,signal,
      body:JSON.stringify({text:target.body+marker})});
    if (!await this.acceptReply(posted.status,projectId,target)) return;
    const note=noteSchema.parse(JSON.parse(posted.body.toString('utf8')));
    await this.db.pool.query(`INSERT INTO incident_sentry_comments(connection_id,external_id,remote_id,comment_id,origin,exported_version)
      SELECT $1,$2,$3,$4,'taskcup',$5 FROM incident_connections c JOIN incident_records r ON r.connection_id=c.id
      WHERE c.id=$1 AND r.external_id=$2 AND c.delivery_revision=$6
      ON CONFLICT(connection_id,external_id,comment_id) DO UPDATE SET remote_id=excluded.remote_id,
        exported_version=greatest(excluded.exported_version,incident_sentry_comments.exported_version)`,
    [target.id,target.external_id,note.commentId??note.id,commentId,target.body_version,target.delivery_revision]);
  }

  private async recoverNote(endpoint:string,headers:Record<string,string>,marker:string,projectId:string,target:Target,signal:AbortSignal) {
    const url=new URL(endpoint);
    for (let page=0;page<20;page++) {
      const existing=await this.outbound.request(url.href,{headers,signal});
      if (!await this.acceptReply(existing.status,projectId,target)) return;
      const notes=z.array(noteSchema).parse(JSON.parse(existing.body.toString('utf8')));
      const note=notes.find(item=>item.data?.text?.endsWith(marker));
      if (note) return note.commentId??note.id;
      const links=existing.headers.link;
      const next=(Array.isArray(links)?links.join(','):links)?.split(',')
        .find(value=>value.includes('rel="next"')&&value.includes('results="true"'));
      const cursor=next&&/cursor="([^"]{1,1000})"/.exec(next)?.[1];
      if (!cursor) return null;
      if (url.searchParams.get('cursor')===cursor) break;
      url.searchParams.set('cursor',cursor);
    }
    throw new Error('Sentry note could not be recovered');
  }

  private async acceptReply(status:number,projectId:string,target:Target) {
    if (status===401 || status===403) await this.requireReconnect(projectId,target);
    if (status>=400 && status<500 && status!==429) return false;
    if (status<200 || status>=300) throw new Error('Sentry synchronization failed');
    return true;
  }

  private async send({projectId,subjectId}:EcosystemJob,signal:AbortSignal,assignment=false) {
    const {rows}=await this.db.pool.query<Target>(`
      SELECT c.id,r.external_id,r.receipt_number,c.delivery_revision,c.actor_id,c.sentry_base_url,c.sentry_organization,
        ${desiredState} AS state, CASE WHEN $3 THEN assignee.email END AS assignee
      FROM incident_records r JOIN incident_connections c ON c.id=r.connection_id
      JOIN issues i ON i.id=r.issue_id AND i.project_id=c.project_id
      JOIN issue_statuses s ON s.id=i.status_id
      LEFT JOIN users assignee ON $3 AND assignee.id=i.assignee_id AND assignee.active AND NOT assignee.service_account
      WHERE r.issue_id=$1 AND c.project_id=$2 AND c.enabled AND c.sentry_organization IS NOT NULL
        AND NOT c.sentry_reconnect_required AND i.security_level_id IS NULL
        AND i.deleted_at IS NULL AND i.archived_at IS NULL AND ($3 OR r.state<>${desiredState})`,[subjectId,projectId,assignment]);
    for (const target of rows) await this.update(projectId,subjectId,target,signal,assignment);
  }

  private async update(projectId:string,issueId:string,target:Target,signal:AbortSignal,assignment:boolean) {
    if (!/^\d{1,30}$/.test(target.external_id)) return;
    const token=await this.db.transaction(async ({client})=>{
      await this.access.lockPermissionChanges(client,'shared');
      const active=await client.query(`
        SELECT FROM incident_connections c JOIN incident_records r ON r.connection_id=c.id
        JOIN issues i ON i.id=r.issue_id AND i.project_id=c.project_id JOIN issue_statuses s ON s.id=i.status_id
        LEFT JOIN users assignee ON $6 AND assignee.id=i.assignee_id AND assignee.active AND NOT assignee.service_account
        WHERE c.id=$1 AND c.enabled AND c.delivery_revision=$2 AND r.external_id=$3 AND r.receipt_number=$4
          AND NOT c.sentry_reconnect_required AND i.security_level_id IS NULL AND i.deleted_at IS NULL AND i.archived_at IS NULL
          AND CASE WHEN $6 THEN assignee.email IS NOT DISTINCT FROM $7 ELSE r.state<>$5 AND ${desiredState}=$5 END
        FOR SHARE OF c`,[target.id,target.delivery_revision,target.external_id,target.receipt_number,target.state,assignment,target.assignee]);
      if (!active.rowCount) return;
      const actor=await this.connections.actor(client,target.actor_id,projectId,true).catch((error:unknown)=>{
        if (error instanceof ApiError && error.getStatus()===404) return;
        throw error;
      });
      if (actor && await this.access.can(actor,'issue.view',{projectId,issueId},client,'read'))
        return this.secrets.read(client,sentryApiSecret(target.id));
    });
    if (!token) return;
    const endpoint=sentryIssueEndpoint(target);
    const response=await this.outbound.request(endpoint,{
      method:'PUT',signal,headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify(assignment?{assignedTo:target.assignee??''}:{status:target.state==='resolved'?'resolved':'unresolved'}),
    });
    if (!await this.acceptReply(response.status,projectId,target)) return;
    signal.throwIfAborted();
    if (assignment) return;
    await this.db.transaction(async tx=>{
      const changed=await tx.client.query(`
        UPDATE incident_records r SET state=$5 FROM incident_connections c
        WHERE r.connection_id=c.id AND c.id=$1 AND c.delivery_revision=$2
          AND r.external_id=$3 AND r.receipt_number=$4 AND r.state<>$5`,
      [target.id,target.delivery_revision,target.external_id,target.receipt_number,target.state]);
      if (changed.rowCount) tx.publish({type:'incidents.issue.changed',payload:{projectId,issueId,provider:'sentry',state:target.state}});
    });
  }

  private requireReconnect(projectId:string,target:Pick<Target,'id'|'delivery_revision'>) {
    return this.db.transaction(async tx=>{
      const changed=await tx.client.query(`UPDATE incident_connections SET sentry_reconnect_required=true
        WHERE id=$1 AND delivery_revision=$2 AND NOT sentry_reconnect_required AND enabled`,
      [target.id,target.delivery_revision]);
      if (!changed.rowCount) return;
      tx.publish({type:'incidents.connection.changed',payload:{projectId,connectionId:target.id,operation:'authorization-required'}});
      await notifyIntegrationAdmins(tx,this.access,projectId,'incidents.manage','incidents.sentry.authorization-required');
    });
  }
}
