import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {issueCommentTextSchema,type Actor} from '@taskcup/shared';
import {randomUUID} from 'node:crypto';
import {ZodError} from 'zod';
import {AccessService,ApiError,Database,EventBus,parse,type Transaction} from '../../core';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {siteFeatureEnabled} from '../../core/site-settings';
import {admittedAccount} from '../../core/selectable-people';
import {IssueActivity,IssueReader,Issues,IssueTransitionPolicy,IssueTransitions} from '../issues';
import {RemoteLinks} from '../issue-extras';
import {EcosystemJobs} from '../ecosystem-jobs';
import {SecretStore} from '../secrets';
import {IncidentConnections,type StoredIncidentConnection} from './connections';
import {normalizedAlert,type NormalizedAlert} from './provider';
import {incidentAlertSecret,incidentReceiptJob} from './receipt';

type Receipt={number:string;connection_revision:number;received_at:Date};
const sourceNames={sentry:'Sentry',pagerduty:'PagerDuty',datadog:'Datadog','new-relic':'New Relic'};
type Outcome='applied'|'ignored'|'rejected';

function permanent(error:unknown) {
  if (error instanceof ZodError) return true;
  if (!(error instanceof ApiError)) return false;
  return [400,401,403,404,409,422].includes(error.getStatus());
}

@Injectable()
export class IncidentImport implements OnModuleInit,OnModuleDestroy {
  private unsubscribe?:()=>void;
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(EventBus) private readonly bus:EventBus,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IncidentConnections) private readonly connections:IncidentConnections,
    @Inject(SecretStore) private readonly secrets:SecretStore,
    @Inject(Issues) private readonly issues:Issues,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(IssueTransitionPolicy) private readonly policy:IssueTransitionPolicy,
    @Inject(IssueTransitions) private readonly transitions:IssueTransitions,
    @Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(RemoteLinks) private readonly links:RemoteLinks,
    @Inject(EcosystemJobs) private readonly jobs:EcosystemJobs,
  ) {}

  onModuleInit() {
    this.jobs.register(incidentReceiptJob,async (job,signal)=>{
      try {
        await this.deliver(job.subjectId,signal);
      } catch (error) {
        if (job.attempts<8 || signal.aborted) throw error;
        await this.db.transaction(tx=>this.finish(tx,job.subjectId,'rejected'));
        return 'discarded';
      }
    });
    this.unsubscribe=this.bus.subscribe(async (event,signal)=>{
      if (event.type!=='incidents.receipt.ready') return;
      const {receiptId}=event.payload;
      await this.db.transaction(async tx=>{
        const {rows:[record]}=await tx.client.query<{project_id:string}>(
          'SELECT project_id FROM incident_receipts WHERE id=$1 AND processed_at IS NULL',[receiptId]);
        signal.throwIfAborted();
        if (record) await this.jobs.enqueue(tx,record.project_id,incidentReceiptJob,receiptId,receiptId);
      });
    },{mode:'durable',name:'incidents.import',fromBeginning:true});
  }

  onModuleDestroy() {this.unsubscribe?.();}

  private async finish(tx:Transaction,id:string,outcome:Outcome) {
    await tx.client.query(`
      UPDATE incident_receipts SET processed_at=statement_timestamp(),outcome=$2 WHERE id=$1 AND processed_at IS NULL`,[id,outcome]);
    await this.secrets.remove(tx.client,incidentAlertSecret(id));
  }

  private async deliver(id:string,signal:AbortSignal) {
    try {
      await this.db.transaction(async tx=>{
        const {client}=tx;
        const {rows:[scope]}=await client.query<{connection_id:string;project_id:string}>(`
          SELECT connection_id,project_id FROM incident_receipts WHERE id=$1 AND processed_at IS NULL`,[id]);
        if (!scope) return;
        await lockIssueConfiguration(client);
        await lockProjectIssueConfiguration(client,scope.project_id);
        await this.access.lockPermissionChanges(client,'shared');
        const connection=await this.connections.read(client,scope.connection_id,scope.project_id,'FOR SHARE OF c');
        const {rows:[receipt]}=await client.query<Receipt>(`
          SELECT number,connection_revision,received_at FROM incident_receipts WHERE id=$1 AND processed_at IS NULL FOR UPDATE`,[id]);
        if (!receipt) return;
        if (!connection.enabled || !connection.typeId || receipt.connection_revision!==connection.deliveryRevision) {
          await this.finish(tx,id,'ignored');
          return;
        }
        const actor=await this.connections.actor(client,connection.actorId,connection.projectId,true);
        const stored=await this.secrets.read(client,incidentAlertSecret(id));
        if (!stored) {
          await this.finish(tx,id,'ignored');
          return;
        }
        const alert=parse(normalizedAlert,JSON.parse(stored));
        signal.throwIfAborted();
        const applied=await this.apply(tx,connection,actor,receipt,alert);
        signal.throwIfAborted();
        await this.finish(tx,id,applied?'applied':'ignored');
      });
    } catch (error) {
      if (!permanent(error))
        throw new Error('Incident receipt processing failed');
      await this.db.transaction(tx=>this.finish(tx,id,'rejected'));
    }
  }

  private async create(tx:Transaction,connection:StoredIncidentConnection,actor:Actor,alert:NormalizedAlert) {
    const projectId=connection.projectId;
    const sourceName=sourceNames[connection.provider];
    const {id}=await this.issues.createInTransaction(tx,actor,projectId,{
      typeId:connection.typeId,title:alert.title,
    },async (issueId)=>{
      if (!alert.url || !await siteFeatureEnabled(tx.client,'links',true)) return;
      const scope={projectId,issueId};
      if (!await this.access.can(actor,'issue-extras.remote-links.edit',scope,tx.client,'write') ||
        !await this.access.can(actor,'link.manage',scope,tx.client,'write')) return;
      const issue=await this.reader.find(actor,{id:issueId},tx.client);
      await this.links.upsert(actor,issue.key,{
        globalId:`incident:${connection.id}:${alert.externalId}`,
        application:{name:sourceName,type:'taskcup.incident.'+connection.provider},
        object:{title:sourceName,url:alert.url},
      });
    },{suppressMentions:true});
    return id;
  }

  private async apply(tx:Transaction,connection:StoredIncidentConnection,actor:Actor,receipt:Receipt,alert:NormalizedAlert) {
    const {client}=tx;
    const {id:connectionId,projectId,provider}=connection;
    const occurredAt=alert.occurredAt??receipt.received_at;
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`incidents.record:${connectionId}:${alert.externalId}`]);
    const {rows:[current]}=await client.query<{issue_id:string|null;linked:boolean;state:string;newer:boolean;sentry_alert_count:number}>(`
      SELECT issue_id,linked,state,sentry_alert_count,($3::timestamptz,$4::bigint)>(occurred_at,receipt_number) AS newer
      FROM incident_records WHERE connection_id=$1 AND external_id=$2`,[connectionId,alert.externalId,occurredAt,receipt.number]);
    if (alert.comment) return !!current?.issue_id && this.applyComment(tx,connection,actor,current.issue_id,alert.comment,alert);
    if (alert.sentry?.action==='assigned') {
      return !!current?.issue_id && this.applyAssignment(tx,connection,actor,current.issue_id,alert,occurredAt);
    }
    if (current?.linked && (alert.sentry?.action==='created' || alert.sentry?.action==='triggered')) return false;
    if (current && !current.newer) return false;
    let issueId=current?.issue_id??null;
    const changed=current?.state!==alert.state;
    const rule=connection.sentryRule;
    const creationSignal=alert.sentry && ['created','triggered'].includes(alert.sentry.action);
    const matches=creationSignal && rule && alert.sentry &&
      (!rule.projects.length || rule.projects.some(project=>alert.sentry!.project.includes(project))) &&
      (!rule.levels.length || rule.levels.some(level=>level===alert.sentry!.level));
    const previousCount=current?.sentry_alert_count??0;
    const alerts=matches && alert.sentry?.action==='triggered'?Math.min(previousCount+1,1_000_000_000):previousCount;
    const create=provider!=='sentry' || (matches && rule && alert.sentry && Math.max(alerts,alert.sentry.count)>=rule.minOccurrences);
    if (issueId && changed) {
      await this.policy.lockSchemeForUpdate(projectId,client);
      const issue=await this.reader.find(actor,{id:issueId},client,true);
      if (issue.projectId!==projectId) return false;
      const statusId=alert.state==='resolved'?connection.resolvedStatusId:connection.reopenedStatusId;
      if (statusId) await this.transitions.transition({id:issueId},statusId,actor);
    } else if (!issueId && !current?.linked && alert.state==='open' && create) {
      issueId=await this.create(tx,connection,actor,alert);
    }
    await client.query(`
      INSERT INTO incident_records(connection_id,external_id,issue_id,state,occurred_at,receipt_number,linked,sentry_alert_count)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT(connection_id,external_id) DO UPDATE SET
        issue_id=excluded.issue_id,state=excluded.state,occurred_at=excluded.occurred_at,
        receipt_number=excluded.receipt_number,linked=excluded.linked,sentry_alert_count=excluded.sentry_alert_count`,
    [connectionId,alert.externalId,issueId,alert.state,occurredAt,receipt.number,Boolean(issueId||current?.linked),alerts]);
    if (issueId && changed) tx.publish({type:'incidents.issue.changed',payload:{projectId,issueId,provider,state:alert.state}});
    return !!issueId && (changed || !current?.issue_id);
  }

  private async applyAssignment(tx:Transaction,connection:StoredIncidentConnection,actor:Actor,issueId:string,
    alert:NormalizedAlert,occurredAt:string|Date) {
    const email=alert.sentry?.assigneeEmail;
    if (email===undefined || !connection.sentrySync) return false;
    const {client}=tx;
    const issue=await this.reader.find(actor,{id:issueId},client,true);
    if (issue.projectId!==connection.projectId) return false;
    let assigneeId:string|null=null;
    if (email) {
      const {rows}=await client.query<{id:string}>(`SELECT u.id FROM users u WHERE lower(u.email)=lower($1)
        AND NOT u.service_account AND ${admittedAccount('u')} LIMIT 2`,[email]);
      if (rows.length!==1 || !(await this.access.can([rows[0]!.id],'issue.assignable',{projectId:issue.projectId},client)).size)
        return false;
      assigneeId=rows[0]!.id;
    }
    const changed=await client.query(`UPDATE incident_records SET sentry_assignment_at=$3
      WHERE connection_id=$1 AND external_id=$2 AND (sentry_assignment_at IS NULL OR sentry_assignment_at<$3)`,
    [connection.id,alert.externalId,occurredAt]);
    if (!changed.rowCount) return false;
    await this.issues.update(actor,{id:issue.id,projectId:issue.projectId},{assigneeId},{omitDetails:true,lockPermissions:true});
    return true;
  }

  private async applyComment(tx:Transaction,connection:StoredIncidentConnection,actor:Actor,issueId:string,
    comment:NonNullable<NormalizedAlert['comment']>,alert:NormalizedAlert) {
    if (!connection.sentrySync || !alert.occurredAt) return false;
    if (/\n\n\[Taskcup [0-9a-f-]{36}\]$/.test(comment.body??'')) return false;
    const {client}=tx;
    const issue=await this.reader.find(actor,{id:issueId},client,true);
    if (issue.projectId!==connection.projectId) return false;
    const {rows:[prior]}=await client.query<{comment_id:string;origin:string;newer:boolean;version:number|null}>(`
      SELECT l.comment_id,l.origin,l.last_seen<$4 AS newer,c.body_version AS version FROM incident_sentry_comments l
      LEFT JOIN issue_comments c ON c.id=l.comment_id
      WHERE l.connection_id=$1 AND l.external_id=$2 AND l.remote_id=$3`,
    [connection.id,alert.externalId,comment.id,alert.occurredAt]);
    if (prior && (!prior.newer || prior.origin==='taskcup')) return false;
    let commentId=prior?.comment_id??randomUUID();
    if (comment.action==='deleted') {
      if (prior?.version) await this.activity.removeComment(actor,issue.key,commentId);
    } else {
      const body=parse(issueCommentTextSchema,comment.body?.trim());
      if (prior?.version) await this.activity.editComment(actor,issue.key,commentId,{body,version:prior.version});
      else commentId=(await this.activity.addCommentToIssue(tx,actor,{projectId:issue.projectId,issueId},body)).id;
    }
    await client.query(`INSERT INTO incident_sentry_comments(connection_id,external_id,remote_id,comment_id,origin,last_seen)
      VALUES($1,$2,$3,$4,'sentry',$5) ON CONFLICT(connection_id,external_id,remote_id)
      DO UPDATE SET last_seen=excluded.last_seen,comment_id=excluded.comment_id`,
    [connection.id,alert.externalId,comment.id,commentId,alert.occurredAt]);
    return true;
  }
}
