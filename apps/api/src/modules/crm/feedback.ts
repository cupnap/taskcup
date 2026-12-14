import {Inject,Injectable,type OnModuleInit} from '@nestjs/common';
import {crmNativeFeedbackSchema,type Actor,type CrmFeedback,type CrmNativeFeedback} from '@taskcup/shared';
import {AccessService,ApiError,Database,parse,type Transaction} from '../../core';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {admittedAccount} from '../../core/selectable-people';
import {siteBaseUrl} from '../../core/site-settings';
import {requireLiveMutationToken} from '../../core/token-admission';
import {EcosystemJobs,type EcosystemJob} from '../ecosystem-jobs';
import {IssueActivity,Issues,IssueStatusChanges,IssueTransitionPolicy,registerInternalCommentSource,type FoundIssue} from '../issues';
import {SecretStore} from '../secrets';
import {moderateCrmComment} from './comment-privacy';
import {nativeChanges} from './native-hooks';
import {recordIdFor} from './provider';
import {salesforceOutbound,salesforceEndpointKey} from './salesforce-soap';
import {CrmRecords} from './records';
import {crmManage,CrmSettings,crmWebhookKey,missingCrm,type CrmConnectionRow} from './settings';

const kind='crm.feedback';
registerInternalCommentSource('crm_internal_comments','crm.notes.view');
type FeedbackRow={
  id:string;issue_id:string;connection_id:string;record_id:string;actor_id:string|null;token_id:string|null;
  moderator_id:string|null;
  oauth_client_id:string|null;occurred_at:Date;last_received_status_at:Date|null;status:string|null;
  comment_external_id:string|null;comment_body:string|null;comment_internal:boolean;delivery_revision:number;
  comment_operation:'create'|'make-private'|'redact';
};

@Injectable()
export class CrmFeedbackWorker implements OnModuleInit {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(CrmSettings) private readonly settings:CrmSettings,@Inject(CrmRecords) private readonly records:CrmRecords,
    @Inject(EcosystemJobs) private readonly queue:EcosystemJobs,@Inject(Issues) private readonly issues:Issues,
    @Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(IssueTransitionPolicy) private readonly workflow:IssueTransitionPolicy,
    @Inject(IssueStatusChanges) private readonly transitions:IssueStatusChanges,@Inject(SecretStore) private readonly secrets:SecretStore) {}

  onModuleInit() {this.queue.register(kind,(job,signal)=>this.receive(job,signal));}

  // A provider's own signed webhook: the connection's signing secret authenticates the request instead of a Taskcup token.
  receiveNative(connectionId:string,header:(name:string)=>string|undefined,raw:Buffer,soap?:{key:string}) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      const unsigned=()=>new ApiError(401,'INVALID_SIGNATURE','Invalid CRM webhook signature');
      const connection=await this.settings.readAnyProject(client,connectionId);
      const secret=connection?.enabled&&connection.importChanges?await this.secrets.read(client,crmWebhookKey(connectionId)):null;
      if (!connection||!secret) throw unsigned();
      if (soap && (connection.provider!=='salesforce' || !salesforceEndpointKey(secret,soap.key))) throw unsigned();
      const changes=(soap?salesforceOutbound(raw):nativeChanges(connection.provider,header,secret,raw,
        await siteBaseUrl(client)+'/api/crm/hooks/'+connectionId))
        .map(change=>parse(crmNativeFeedbackSchema,change));
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client,connection.projectId);
      await this.access.lockPermissionChanges(client,'shared');
      for (const change of changes) await this.admit(tx,null,connection,change,true);
      return {accepted:true as const};
    });
  }

  submit(actor:Actor,projectId:string,connectionId:string,input:CrmFeedback) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      await this.settings.authorize(tx,actor,projectId);
      await requireLiveMutationToken(client,actor,projectId);
      const connection=await this.settings.read(client,projectId,connectionId,'FOR SHARE');
      return this.admit(tx,actor,connection,input,false);
    });
  }

  private async admit(tx:Transaction,actor:Actor|null,connection:CrmConnectionRow,input:CrmNativeFeedback,quiet:boolean) {
    const {client}=tx;
    const projectId=connection.projectId,connectionId=connection.id;
    if (Date.parse(input.occurredAt)>Date.now()+5*60_000)
      throw new ApiError(400,'INVALID_INPUT','The CRM change time is in the future');
    if (!connection.enabled||!connection.importChanges) throw missingCrm();
    const reference=recordIdFor(connection.provider,input.recordId),change=input.commentPrivacy;
    const {rows:[record]}=await client.query<{id:string;issue_id:string}>(`
      SELECT id,issue_id FROM crm_records WHERE connection_id=$1 AND record_id=$2 AND state='linked' AND (NOT remote_missing OR $3)`,
    [connectionId,reference,quiet&&!!change]);
    if (!record) {
      if (quiet) return;
      throw missingCrm();
    }
    if (actor) await this.records.target(client,actor,projectId,{id:record.issue_id});
    const status=connection.provider==='zendesk'?input.status?.toLowerCase():input.status;
    const {rows:[inserted]}=await client.query<{id:string}>(`
      INSERT INTO crm_feedback(record_id,event_id,delivery_revision,actor_id,token_id,oauth_client_id,
        occurred_at,status,comment_external_id,comment_body,comment_internal,comment_operation)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING id`,
    [record.id,input.eventId,connection.deliveryRevision,actor?.id??null,actor?.token?.id??null,actor?.token?.oauthClientId??null,
      input.occurredAt,status??null,input.comment?.id??change?.id??null,
      input.comment?.body??(change?.action==='redact'?change.body:null),input.comment?.internal??false,change?.action??'create']);
    if (inserted) {
      // Record the privacy constraint at admission. A creation job can run
      // before a moderation job retries, but must already use the safe body.
      if (change?.action==='make-private'||(quiet&&input.comment?.internal)) await client.query(`
        INSERT INTO crm_feedback_comments(record_id,external_id,force_internal) VALUES($1,$2,true)
        ON CONFLICT(record_id,external_id) DO UPDATE SET force_internal=true`,
      [record.id,change?.id??input.comment!.id]);
      if (change?.action==='redact') await client.query(`
        INSERT INTO crm_feedback_comments AS c(record_id,external_id,redacted_at,redacted_event_id,pending_redacted_body)
        VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(record_id,external_id) DO UPDATE SET
          redacted_at=excluded.redacted_at,redacted_event_id=excluded.redacted_event_id,pending_redacted_body=excluded.pending_redacted_body
        WHERE c.redacted_at IS NULL OR (c.redacted_at,c.redacted_event_id)<(excluded.redacted_at,excluded.redacted_event_id)`,
      [record.id,change.id,input.occurredAt,input.eventId,change.body]);
      await this.queue.enqueue(tx,projectId,kind,inserted.id,inserted.id);
      return inserted;
    }
    const {rows:[previous]}=await client.query<{id:string}>(
      'SELECT id FROM crm_feedback WHERE record_id=$1 AND event_id=$2',[record.id,input.eventId]);
    if (quiet && change && previous) {
      // Older workers could discard moderation after authenticating the webhook. Use the
      // original job ID as a distinct, stable request ID for one recovery of that receipt.
      const {rows:[discarded]}=await client.query<{id:string}>(`
        SELECT j.id FROM ecosystem_jobs j JOIN crm_feedback f ON f.id=j.subject_id
        WHERE j.kind=$1 AND j.subject_id=$2 AND j.request_id=$2 AND j.outcome='discarded'
          AND f.actor_id IS NULL AND f.comment_operation=$3 AND f.comment_external_id=$4`,
      [kind,previous.id,change.action,change.id]);
      if (discarded) await this.queue.enqueue(tx,projectId,kind,previous.id,discarded.id);
    }
    return previous!;
  }

  private async receive(job:EcosystemJob,signal:AbortSignal) {
    try {
      await this.db.transaction(async tx=>{
        signal.throwIfAborted();
        const {client}=tx,projectId=job.projectId;
        await lockIssueConfiguration(client);
        await lockProjectIssueConfiguration(client,projectId);
        await this.access.lockPermissionChanges(client,'shared');
        const {rows:[feedback]}=await client.query<FeedbackRow>(`
          SELECT f.*,r.issue_id,r.connection_id,r.last_received_status_at,c.actor_id AS moderator_id FROM crm_feedback f
          JOIN crm_records r ON r.id=f.record_id
          JOIN crm_connections c ON c.id=r.connection_id
          WHERE f.id=$1 AND r.project_id=$2 AND r.state='linked'
            AND (NOT r.remote_missing OR (f.actor_id IS NULL AND f.comment_operation<>'create'))`,[job.subjectId,projectId]);
        if (!feedback) throw missingCrm();
        if (feedback.actor_id===null && feedback.comment_operation!=='create') {
          // Admission authenticated the provider and bound the request to its record.
          // Moderation only narrows access to a comment already owned by that record.
          const {rows:[issue]}=await client.query<{id:string;projectId:string}>(
            'SELECT id,project_id AS "projectId" FROM issues WHERE id=$1 FOR UPDATE',[feedback.issue_id]);
          if (issue) await this.changeComment(tx,feedback.moderator_id,issue,feedback);
          await client.query('UPDATE crm_feedback SET comment_body=NULL WHERE id=$1',[feedback.id]);
          return;
        }
        const connection=await this.settings.read(client,projectId,feedback.connection_id,'FOR SHARE');
        if (!connection.enabled||!connection.importChanges||connection.deliveryRevision!==feedback.delivery_revision) throw missingCrm();
        await this.requireRequester(client,feedback,projectId);
        const actor=await this.settings.account(client,connection.actorId,true);
        await this.workflow.lockSchemeForUpdate(projectId,client);
        const issue=await this.records.target(client,actor,projectId,{id:feedback.issue_id},true);
        const category=Object.entries(connection.statusMap).find(([,value])=>value===feedback.status)?.[0];
        let changed=false;
        if (category && (!feedback.last_received_status_at || feedback.occurred_at>feedback.last_received_status_at)) {
          changed=await this.applyStatus(tx,actor,issue,category,feedback);
        }
        if (feedback.comment_external_id) changed=await this.addComment(tx,actor,issue,feedback)||changed;
        if (changed) tx.publish({type:'crm.record.synchronized',payload:{projectId,issueId:issue.id,provider:connection.provider}});
        await client.query('UPDATE crm_feedback SET comment_body=NULL WHERE id=$1',[job.subjectId]);
      });
    } catch (error) {
      if (!(error instanceof ApiError) || ![400,401,403,404,409,422].includes(error.getStatus())) throw error;
      await this.db.pool.query('UPDATE crm_feedback SET comment_body=NULL WHERE id=$1',[job.subjectId]);
      return 'discarded' as const;
    }
  }

  private async requireRequester(client:Transaction['client'],feedback:FeedbackRow,projectId:string) {
    if (feedback.actor_id===null) {
      if (!await this.secrets.read(client,crmWebhookKey(feedback.connection_id))) throw missingCrm();
      return;
    }
    const {rows:[person]}=await client.query<{id:string;sysadmin:boolean}>(`
      SELECT id,sysadmin FROM users u WHERE id=$1 AND ${admittedAccount('u')} FOR SHARE OF u`,[feedback.actor_id]);
    if (!person) throw missingCrm();
    const requester:Actor={...person,sessionId:''};
    await this.access.requireProject(requester,crmManage,projectId,client,undefined,'write');
    await this.records.target(client,requester,projectId,{id:feedback.issue_id});
    if (feedback.token_id) await requireLiveMutationToken(client,{...requester,token:{
      id:feedback.token_id,scopes:[],serviceAccount:false,oauthClientId:feedback.oauth_client_id??undefined,
    }},projectId);
  }

  private async applyStatus(tx:Transaction,actor:Actor,issue:FoundIssue,
    category:string,feedback:FeedbackRow) {
    const {client}=tx;
    const {rows:candidates}=await client.query<{id:string}>(`
      SELECT id FROM issue_statuses WHERE project_id=$1 AND category=$2 AND NOT retiring
      ORDER BY (id=$3) DESC,position,id`,[issue.projectId,category,issue.statusId]);
    let destination=candidates.find(({id})=>id===issue.statusId);
    for (const candidate of destination?[]:candidates) {
      const transition=await this.transitions.prepare(tx,issue,candidate.id,actor).catch((error:unknown)=>{
        if (error instanceof ApiError && error.getStatus()===409) return undefined;
        throw error;
      });
      if (!transition || transition.requiredFields?.length) continue;
      await this.issues.applyTransition(actor,issue,transition);
      destination=candidate;
      break;
    }
    if (!destination) return false;
    await client.query(`
      UPDATE crm_records SET last_received_status_at=$2,last_sent_status=$3 WHERE id=$1`,
    [feedback.record_id,feedback.occurred_at,feedback.status]);
    return destination.id!==issue.statusId;
  }

  private async addComment(tx:Transaction,actor:Actor,issue:{id:string;projectId:string},feedback:FeedbackRow) {
    const {client}=tx;
    const body=feedback.comment_body;
    if (!body) return false;
    const sent=/\n\n\[Taskcup delivery ([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:\/\d+)?\]\s*$/i.exec(body)?.[1];
    if (sent && (await client.query('SELECT FROM crm_deliveries WHERE record_id=$1 AND event_id=$2',
      [feedback.record_id,sent])).rowCount) return false;
    const {rows:[known]}=await client.query<{local_id:string|null;force_internal:boolean;pending_redacted_body:string|null}>(`
      INSERT INTO crm_feedback_comments(record_id,external_id) VALUES($1,$2)
      ON CONFLICT(record_id,external_id) DO UPDATE SET external_id=excluded.external_id
      RETURNING local_id,force_internal,pending_redacted_body`,
    [feedback.record_id,feedback.comment_external_id]);
    if (known?.local_id) {
      if (feedback.comment_internal) await moderateCrmComment(tx,this.activity,actor.id,issue,known.local_id,{action:'make-private'});
      return false;
    }
    const internal=feedback.comment_internal||known?.force_internal;
    const content=known?.pending_redacted_body??body;
    if (internal) await this.access.requireProject(actor,'issue.comment',issue.projectId,client,issue.id,'write');
    const posted=internal
      ? (await client.query<{id:string}>(`INSERT INTO crm_internal_comments(issue_id,author_id,body) VALUES($1,$2,$3) RETURNING id`,
        [issue.id,actor.id,content])).rows[0]!
      : await this.activity.addCommentToIssue(tx,actor,{issueId:issue.id,projectId:issue.projectId},content);
    await client.query(`
      UPDATE crm_feedback_comments SET local_id=$3,pending_redacted_body=NULL WHERE record_id=$1 AND external_id=$2`,
    [feedback.record_id,feedback.comment_external_id,posted.id]);
    return !internal;
  }

  private async changeComment(tx:Transaction,actorId:string|null,issue:{id:string;projectId:string},feedback:FeedbackRow) {
    if (feedback.comment_operation==='make-private') {
      const {rows:[receipt]}=await tx.client.query<{local_id:string|null}>(`
        SELECT local_id FROM crm_feedback_comments WHERE record_id=$1 AND external_id=$2`,
      [feedback.record_id,feedback.comment_external_id]);
      if (receipt?.local_id) await moderateCrmComment(tx,this.activity,actorId,issue,receipt.local_id,{action:'make-private'});
      return;
    }
    const {rows:[receipt]}=await tx.client.query<{local_id:string;body:string}>(`
      WITH pending AS (
        SELECT c.record_id,c.external_id,c.local_id,c.pending_redacted_body AS body
        FROM crm_feedback_comments c JOIN crm_feedback f ON f.record_id=c.record_id AND f.comment_external_id=c.external_id
        WHERE f.id=$1 AND c.redacted_event_id=f.event_id AND c.local_id IS NOT NULL AND c.pending_redacted_body IS NOT NULL
        FOR UPDATE OF c
      )
      UPDATE crm_feedback_comments c SET pending_redacted_body=NULL
      FROM pending WHERE c.record_id=pending.record_id AND c.external_id=pending.external_id
      RETURNING pending.local_id,pending.body`,[feedback.id]);
    if (receipt) await moderateCrmComment(tx,this.activity,actorId,issue,receipt.local_id,{action:'redact',body:receipt.body});
  }
}
