import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {crmCredentialSchema,plainTextDocument,type Actor,type CrmCredential,type CrmImport,type DeliveredEvent} from '@taskcup/shared';
import {AccessService,ApiError,Database,EventBus,visibleIssues,type Transaction} from '../../core';
import {bulkTaskEvents} from '../../core/issue-event-projection';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {siteOutbound} from '../../core/outbound';
import {Retention} from '../../core/retention';
import {siteFeatureEnabled} from '../../core/site-settings';
import {EcosystemJobs,RetryLater,retryReason,type EcosystemJob} from '../ecosystem-jobs';
import {lockEditorRenderer,readEditorRenderer} from '../editor';
import {RemoteLinks} from '../issue-extras';
import {IssueReader,Issues,IssueTransitionPolicy,recordIssueChanges,registerIssueExtension} from '../issues';
import {SecretStore} from '../secrets';
import {CrmApi,CrmProviderFailure,providerName,recordUrl} from './provider';
import {CrmRecords,crmImportJob,type CrmRecord} from './records';
import {crmKey,CrmSettings,missingCrm,type CrmConnectionRow} from './settings';

const statusJob='crm.status';
const commentJob='crm.comment';
registerIssueExtension({key:'crmRecord',history:{labelKey:'crm.history'}});
type CommentChange='created'|'edited'|'deleted';
type Trigger={eventId:string;issueId:string;projectId:string;commentId?:string;commentChange?:CommentChange};
type ExportRow=CrmRecord & {comment_id:string|null;comment_change:CommentChange|null;export_revision:number;last_sent_status:string|null};
type ExportOperation={
  record:ExportRow;connection:CrmConnectionRow;value:string;commentRevision?:number;
};

function eventTrigger(event:DeliveredEvent):Trigger|undefined {
  if (event.type==='issue.commented'||event.type==='issue.comment.edited'||event.type==='issue.comment.deleted') {
    if (event.payload.commentAccess || ('commentNextAccess' in event.payload && event.payload.commentNextAccess)) return;
    const {projectId,issueId,commentId}=event.payload;
    const commentChange=event.type==='issue.commented'?'created':event.type==='issue.comment.edited'?'edited':'deleted';
    return {eventId:event.id,projectId,issueId,commentId,commentChange};
  }
  if (event.type==='issue.updated'&&event.payload.fields.includes('statusId')) {
    const {projectId,issueId}=event.payload;
    return {eventId:event.id,projectId,issueId};
  }
}

const outboundFailure=(error:ApiError)=>(error.getResponse() as {error?:{code?:string}}).error?.code?.startsWith('OUTBOUND_')===true;

function outcome(error:unknown):Exclude<CrmImport['state'],'pending'|'linked'>|undefined {
  if (error instanceof CrmProviderFailure) return error.outcome==='record-forbidden'?'access-revoked':error.outcome;
  if (error instanceof ApiError && !outboundFailure(error)) {
    if ([401,403,404].includes(error.getStatus())) return 'access-revoked';
    if ([400,422].includes(error.getStatus())) return 'failed';
  }
}

const retryLater=(error:unknown)=>error instanceof RetryLater?error:new RetryLater(retryReason(error));

@Injectable()
export class CrmWorker implements OnModuleInit,OnModuleDestroy {
  private unsubscribe?:()=>void;
  private readonly outbound:ReturnType<typeof siteOutbound>;
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(EventBus) private readonly bus:EventBus,@Inject(EcosystemJobs) private readonly queue:EcosystemJobs,
    @Inject(CrmSettings) private readonly settings:CrmSettings,@Inject(CrmRecords) private readonly records:CrmRecords,
    @Inject(SecretStore) private readonly secrets:SecretStore,@Inject(Issues) private readonly issues:Issues,
    @Inject(IssueReader) private readonly reader:IssueReader,@Inject(RemoteLinks) private readonly links:RemoteLinks,
    @Inject(IssueTransitionPolicy) private readonly workflow:IssueTransitionPolicy) {
    this.outbound=siteOutbound(db.pool);
  }

  onModuleInit() {
    this.queue.register(crmImportJob,(job,signal)=>this.import(job,signal));
    this.queue.register(statusJob,(job,signal)=>this.export(job,false,signal));
    this.queue.register(commentJob,(job,signal)=>this.export(job,true,signal));
    this.unsubscribe=this.bus.subscribe(async (event,signal)=>{
      if (event.type==='bulk.completed') {
        const {rowCount}=await this.db.pool.query(`
          SELECT FROM crm_connections WHERE enabled AND project_id=ANY($1::uuid[]) LIMIT 1`,[event.payload.projectIds]);
        if (!rowCount) return;
        const events=await bulkTaskEvents(this.db.pool,event);
        const triggers=events.flatMap(({event:projected})=>{
          const trigger=eventTrigger(projected);
          return trigger?[trigger]:[];
        });
        for (let offset=0;offset<triggers.length;offset+=256) {
          signal.throwIfAborted();
          await this.admit(triggers.slice(offset,offset+256));
        }
        return;
      }
      const trigger=eventTrigger(event);
      if (trigger) await this.admit([trigger]);
    },{mode:'durable',name:'crm.export'});
  }

  onModuleDestroy() {this.unsubscribe?.();}

  private admit(triggers:Trigger[]) {
    return this.db.transaction(async tx=>{
      const {rows}=await tx.client.query<{id:string;project_id:string;event_id:string;comment_id:string|null}>(`
        WITH jobs AS (
          SELECT r.id,r.project_id,e."eventId",e."commentId",e."commentChange",c.delivery_revision
          FROM jsonb_to_recordset($1::jsonb) e("issueId" uuid,"eventId" uuid,"projectId" uuid,"commentId" uuid,"commentChange" text)
          JOIN crm_records r ON r.issue_id=e."issueId" AND r.project_id=e."projectId"
          JOIN crm_connections c ON c.id=r.connection_id AND c.enabled AND NOT c.authorization_required
          WHERE NOT r.remote_missing AND
            CASE WHEN e."commentId" IS NOT NULL THEN c.export_comments AND NOT EXISTS (
              SELECT FROM crm_feedback_comments f WHERE f.record_id=r.id AND f.local_id=e."commentId")
            ELSE c.status_map<>'{}'::jsonb END
        ), admitted AS (
          INSERT INTO crm_deliveries(record_id,event_id,comment_id,comment_change,delivery_revision)
          SELECT id,"eventId","commentId","commentChange",delivery_revision FROM jobs
          ON CONFLICT DO NOTHING RETURNING record_id,event_id,comment_id
        )
        SELECT j.id,j.project_id,a.event_id,a.comment_id FROM admitted a
          JOIN jobs j ON j.id=a.record_id AND j."eventId"=a.event_id
        ORDER BY j.project_id,j.id,a.event_id`,[JSON.stringify(triggers)]);
      for (const row of rows) await this.queue.enqueue(tx,row.project_id,row.comment_id?commentJob:statusJob,row.id,row.event_id);
    });
  }

  private async client(connection:CrmConnectionRow,assertCurrent:()=>Promise<void>,signal:AbortSignal) {
    const stored=await this.secrets.read(this.db.pool,crmKey(connection.id));
    if (!stored) throw missingCrm();
    const credential=crmCredentialSchema.safeParse(JSON.parse(stored));
    if (!credential.success) throw new CrmProviderFailure('failed');
    const data=credential.data;
    const grant=connection.portalId&&data.kind==='oauth'
      ? {accountId:connection.portalId,saveRefreshToken:(token:string)=>this.saveRefreshToken(connection,data,token)}
      : undefined;
    return new CrmApi(this.outbound,connection.provider,connection.baseUrl,data,assertCurrent,signal,grant);
  }

  private saveRefreshToken(connection:CrmConnectionRow,previous:Extract<CrmCredential,{kind:'oauth'}>,refreshToken:string) {
    return this.db.transaction(async ({client})=>{
      await this.settings.read(client,connection.projectId,connection.id,'FOR UPDATE');
      const reference=crmKey(connection.id);
      const stored=await this.secrets.read(client,reference);
      const previousGrant=stored&&crmCredentialSchema.safeParse(JSON.parse(stored));
      if (!previousGrant||!previousGrant.success||previousGrant.data.kind!=='oauth'||
        previousGrant.data.refreshToken!==previous.refreshToken||previousGrant.data.clientId!==previous.clientId||
        previousGrant.data.clientSecret!==previous.clientSecret) throw Error('CRM credential changed while refreshing');
      await this.secrets.put(client,reference,JSON.stringify({...previousGrant.data,refreshToken}));
    });
  }

  private async importScope({client}:Transaction,job:EcosystemJob,lock=false) {
    const {rows:[record]}=await client.query<CrmRecord>(
      `SELECT * FROM crm_records WHERE id=$1 AND project_id=$2 AND request_id=$3 AND state='pending'`,
      [job.subjectId,job.projectId,job.requestId]);
    if (!record) throw missingCrm();
    const connection=await this.settings.read(client,job.projectId,record.connection_id,lock?'FOR SHARE':'');
    if (!connection.enabled||!connection.typeId||connection.authorization==='required'||
      connection.deliveryRevision!==record.delivery_revision) throw missingCrm();
    await this.records.requireRequester(client,record);
    const actor=await this.settings.account(client,connection.actorId,lock);
    if (!record.target_issue_id) await this.access.requireProject(actor,'issue.create',job.projectId,client,undefined,'write');
    return {record,connection,actor};
  }

  private async import(job:EcosystemJob,signal:AbortSignal) {
    let active:CrmConnectionRow|undefined;
    try {
      const scope=()=>this.db.transaction(tx=>this.importScope(tx,job));
      const {record,connection}=await scope();
      active=connection;
      const remote=await this.client(connection,async()=>{await scope();},signal);
      const details=await remote.read(record.record_id);
      signal.throwIfAborted();
      await this.db.transaction(async tx=>{
        const {client}=tx;
        await lockIssueConfiguration(client);
        await lockProjectIssueConfiguration(client,job.projectId);
        await this.access.lockPermissionChanges(client,'shared');
        const current=await this.importScope(tx,job,true);
        await this.workflow.lockSchemeForUpdate(job.projectId,client);
        let issueId:string;
        if (current.record.target_issue_id) {
          const issue=await this.records.target(client,current.actor,job.projectId,{id:current.record.target_issue_id},true);
          await this.link(tx,current.actor,current.connection,current.record,issue.id);
          issueId=issue.id;
        } else {
          await lockEditorRenderer(client,job.projectId,'description');
          const renderer=await readEditorRenderer(client,job.projectId,'description');
          const created=await this.issues.createInTransaction(tx,current.actor,job.projectId,{
            title:details.title,typeId:current.connection.typeId,
            description:renderer==='plain'?details.description:plainTextDocument(details.description),
          },id=>this.link(tx,current.actor,current.connection,current.record,id),{suppressMentions:true});
          issueId=created.id;
        }
        signal.throwIfAborted();
        await client.query("UPDATE crm_records SET issue_id=$2,target_issue_id=NULL,state='linked' WHERE id=$1",[record.id,issueId]);
        await recordIssueChanges(tx,{id:issueId,projectId:job.projectId},current.actor.id,
          [{field:'crmRecord',before:null,after:providerName[connection.provider]}]);
        tx.publish({type:'crm.record.linked',payload:{projectId:job.projectId,issueId,provider:connection.provider}});
      });
    } catch(error) {
      if (active && error instanceof CrmProviderFailure && error.outcome==='access-revoked') await this.settings.reportRevoked(active);
      const state=outcome(error);
      if (!state) throw retryLater(error);
      await this.db.pool.query(`
        UPDATE crm_records SET state=$3 WHERE id=$1 AND request_id=$2 AND state='pending'`,
      [job.subjectId,job.requestId,state]);
      return 'discarded' as const;
    }
  }

  private async link(tx:Transaction,actor:Actor,connection:CrmConnectionRow,record:CrmRecord,issueId:string) {
    const {client}=tx;
    const target={issueId,projectId:connection.projectId};
    if (!await siteFeatureEnabled(client,'links',true)||
      !await this.access.can(actor,'issue-extras.remote-links.edit',target,client,'write')||
      !await this.access.can(actor,'link.manage',target,client,'write')) return;
    const issue=await this.reader.find(actor,{id:issueId},client);
    const name=providerName[connection.provider];
    await this.links.upsert(actor,issue.key,{
      globalId:'crm:'+record.id,
      application:{name,type:'taskcup.crm.'+connection.provider},
      object:{title:name+' '+record.record_id,url:recordUrl(connection.provider,connection.baseUrl,connection.portalId,record.record_id)},
    });
  }

  private async exportScope({client}:Transaction,job:EcosystemJob,isComment:boolean):Promise<ExportOperation> {
    const {rows:[record]}=await client.query<ExportRow>(`
      SELECT r.*,d.comment_id,d.comment_change,d.delivery_revision AS export_revision
      FROM crm_deliveries d JOIN crm_records r ON r.id=d.record_id
      WHERE d.record_id=$1 AND d.event_id=$2 AND r.project_id=$3 AND r.state='linked' AND NOT r.remote_missing`,
    [job.subjectId,job.requestId,job.projectId]);
    if (!record?.issue_id) throw missingCrm();
    const connection=await this.settings.read(client,job.projectId,record.connection_id);
    if (!connection.enabled||connection.authorization==='required'||connection.deliveryRevision!==record.export_revision) throw missingCrm();
    const actor=await this.settings.account(client,connection.actorId);
    const {sql,values}=visibleIssues(this.access,actor);
    const {rows:[issue]}=await client.query<{id:string;category:keyof CrmConnectionRow['statusMap']}>(`
      SELECT i.id,s.category FROM (${sql}) i JOIN issue_statuses s ON s.id=i.status_id
      WHERE i.id=$${values.length+1} AND i.project_id=$${values.length+2} AND i.security_level_id IS NULL`,
    [...values,record.issue_id,job.projectId]);
    if (!issue) throw missingCrm();
    if (!isComment) {
      const value=connection.statusMap[issue.category];
      if (!value) throw missingCrm();
      return {record,connection,value};
    }
    if (!connection.exportComments||!record.comment_id) throw missingCrm();
    const {rows:[receipt]}=await client.query<{initial_event_id:string;revision:number|null;deleted:boolean}>(`
      SELECT initial_event_id,revision,deleted FROM crm_comment_receipts WHERE record_id=$1 AND comment_id=$2`,
    [record.id,record.comment_id]);
    if (receipt?.deleted) throw missingCrm();
    if (record.comment_change==='deleted') {
      if (!receipt) throw missingCrm();
      return {record,connection,value:'Comment from Taskcup delivery '+receipt.initial_event_id+' was deleted in Taskcup.'};
    }
    const {rows:[comment]}=await client.query<{body:string;version:number}>(`
      SELECT c.body,c.body_version AS version FROM issue_comments c JOIN users u ON u.id=c.author_id
      WHERE c.issue_id=$1 AND c.id=$2 AND c.visibility_kind='public' AND NOT u.anonymous_author`,[issue.id,record.comment_id]);
    if (!comment || (receipt?.revision??0)>=comment.version) throw missingCrm();
    const prefix=record.comment_change==='edited'&&receipt&&receipt.initial_event_id!==job.requestId
      ? 'Comment from Taskcup delivery '+receipt.initial_event_id+' was updated in Taskcup.\n\n' : '';
    return {record,connection,value:prefix+comment.body,commentRevision:comment.version};
  }

  private async export(job:EcosystemJob,isComment:boolean,signal:AbortSignal) {
    let active:ExportOperation|undefined;
    try {
      const scope=()=>this.db.transaction(tx=>this.exportScope(tx,job,isComment));
      active=await scope();
      const {record,connection,value}=active;
      const remote=await this.client(connection,async()=>{
        const current=await scope();
        if (current.value!==value||current.commentRevision!==active?.commentRevision)
          throw Error('CRM delivery source changed before sending');
      },signal);
      if (isComment) {
        await this.db.pool.query(`
          INSERT INTO crm_comment_receipts(record_id,comment_id,initial_event_id)
          VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[record.id,record.comment_id,job.requestId]);
        await remote.comment(record.record_id,value,job.requestId,job.attempts>1);
        await this.db.pool.query(`
          UPDATE crm_comment_receipts SET revision=greatest(revision,$3::int),
            deleted=deleted OR $4::boolean,updated_at=clock_timestamp()
          WHERE record_id=$1 AND comment_id=$2`,
        [record.id,record.comment_id,active.commentRevision??null,record.comment_change==='deleted']);
      } else if (record.last_sent_status!==value) {
        await remote.status(record.record_id,value);
        await this.db.pool.query(`
          UPDATE crm_records r SET last_sent_status=$2 FROM crm_connections c
          WHERE r.id=$1 AND c.id=r.connection_id AND c.delivery_revision=$3`,
        [record.id,value,connection.deliveryRevision]);
      }
    } catch(error) {
      if (active && error instanceof CrmProviderFailure) {
        const {connection,record}=active;
        if (error.outcome==='access-revoked') await this.settings.reportRevoked(connection);
        if (error.outcome==='source-missing') {
          await this.db.pool.query(`
            UPDATE crm_records r SET remote_missing=true FROM crm_connections c
            WHERE r.id=$1 AND c.id=r.connection_id AND c.delivery_revision=$2 AND NOT r.remote_missing`,
          [record.id,connection.deliveryRevision]);
        }
      }
      if (error instanceof CrmProviderFailure && error.outcome==='record-forbidden') throw new RetryLater('crm-record-forbidden');
      if (outcome(error)) return 'discarded' as const;
      throw retryLater(error);
    }
  }
}

@Injectable()
export class CrmRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) {super();}
  async purge() {
    return this.db.transaction(async ({client})=>{
      const {rowCount:feedback}=await client.query(`
        DELETE FROM crm_feedback WHERE id IN (SELECT id FROM crm_feedback
          WHERE created_at<statement_timestamp()-interval '30 days' ORDER BY created_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const {rowCount:comments}=await client.query(`
        DELETE FROM crm_comment_receipts WHERE (record_id,comment_id) IN (
          SELECT record_id,comment_id FROM crm_comment_receipts WHERE deleted
            AND updated_at<statement_timestamp()-interval '30 days'
          ORDER BY updated_at,record_id,comment_id LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const {rowCount:records}=await client.query(`
        DELETE FROM crm_records WHERE id IN (
          SELECT id FROM crm_records WHERE state IN ('source-missing','access-revoked','failed')
            AND created_at<statement_timestamp()-interval '30 days' ORDER BY created_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const {rowCount:deliveries}=await client.query(`
        DELETE FROM crm_deliveries WHERE (created_at,record_id,event_id) IN (
          SELECT d.created_at,d.record_id,d.event_id FROM crm_deliveries d WHERE d.created_at<statement_timestamp()-interval '30 days'
            AND NOT EXISTS(SELECT FROM ecosystem_jobs j WHERE j.kind IN ('crm.status','crm.comment')
              AND j.subject_id=d.record_id AND j.request_id=d.event_id AND j.finished_at IS NULL)
          ORDER BY d.created_at,d.record_id,d.event_id LIMIT 1000 FOR UPDATE OF d SKIP LOCKED)`);
      const {rowCount:retired}=await client.query(`
        WITH retired_connection AS MATERIALIZED (
          SELECT id FROM crm_connections WHERE deleted_at<statement_timestamp()-interval '30 days'
          ORDER BY deleted_at,id LIMIT 1
        ), retired_records AS (
          SELECT r.id FROM retired_connection c JOIN crm_records r ON r.connection_id=c.id
          WHERE NOT EXISTS(SELECT FROM crm_deliveries d WHERE d.record_id=r.id)
          ORDER BY r.record_id LIMIT 1000 FOR UPDATE OF r SKIP LOCKED
        )
        DELETE FROM crm_records WHERE id IN (SELECT id FROM retired_records)`);
      const {rowCount:connections}=await client.query(`
        DELETE FROM crm_connections WHERE id IN (
          SELECT c.id FROM crm_connections c
          WHERE c.deleted_at<statement_timestamp()-interval '30 days'
            AND NOT EXISTS(SELECT FROM crm_records r WHERE r.connection_id=c.id)
          ORDER BY c.deleted_at,c.id LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      const {rowCount:secrets}=await client.query(`
        DELETE FROM integration_secrets WHERE namespace='crm.credentials' AND reference IN (
          SELECT reference FROM integration_secrets s WHERE s.namespace='crm.credentials'
            AND NOT EXISTS(SELECT FROM crm_connections c WHERE c.id=s.reference::uuid)
          ORDER BY reference LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      return Math.max(feedback??0,comments??0,records??0,deliveries??0,retired??0,connections??0,secrets??0);
    });
  }
}
