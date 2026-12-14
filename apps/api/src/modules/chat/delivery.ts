import {Inject,Injectable,Logger,type OnApplicationBootstrap,type OnModuleDestroy} from '@nestjs/common';
import {BackgroundPoll} from '../../core/background-poll';
import type {ChatProvider} from '@taskcup/shared';
import {AccessService,ApiError,Database,tokenHash} from '../../core';
import {notificationCommentSql} from '../notifications';
import {IssueReader} from '../issues';
import {QueryService} from '../query';
import {SecretStore} from '../secrets';
import {ChatDirectory,type ChatConversation,type ChatInstallationRecord,type Connection} from './directory';
import {taskcupIssueUrl} from './bot';
import {ChatDeliveryQueue,chatDeliveryWork,messageSecret} from './delivery-queue';
import {TeamsUncertainError} from './teams-provider';
import {CHAT_TRANSPORTS,ChatRateDeferredError,ChatRateLimitError,type ChatOutboundContent,type ChatTransport} from './transport';
import {chatCopy} from './locale';

const retry=[5,15,45,135,405] as const;
const pendingStates = "state IN ('queued','retrying','running','sending')";
const commentEvent = (event:string|null) => event === 'issue.commented' || event === 'issue.comment.edited';
const commentSource = `(
  d.event_type IS DISTINCT FROM 'issue.commented' AND d.event_type IS DISTINCT FROM 'issue.comment.edited' OR EXISTS (
    SELECT FROM outbox_events e WHERE e.id=CASE WHEN pg_input_is_valid(split_part(d.source_key,':',1),'uuid')
      THEN split_part(d.source_key,':',1)::uuid END
      AND e.payload ? 'commentId' AND CASE WHEN d.kind='channel' THEN
        NOT (e.payload ?| ARRAY['commentAccess','commentNextAccess']) AND EXISTS (
          SELECT FROM issue_comments c WHERE c.id=(e.payload->>'commentId')::uuid AND c.issue_id=d.issue_id AND c.visibility_kind='public'
        ) ELSE ${notificationCommentSql("(e.payload->>'commentId')::uuid","d.issue_id","d.owner_id",
          "(e.payload->'commentAccess')","(e.payload->'commentNextAccess')")} END
  )
)`;
type Outcome='sent'|'skipped'|'retrying'|'failed'|'uncertain';
type Job={
  id:string;kind:'automation'|'channel'|'personal'|'security'|'reply';conversation_id:string;
  subscription_id:string|null;link_id:string|null;rule_id:string|null;rule_version:string|null;
  project_id:string|null;issue_id:string|null;event_type:string|null;owner_id:string|null;actor_id:string|null;
  created_at:Date;attempt_count:number;lease:string;previous_state:string;
};
@Injectable()
export class ChatDelivery implements OnApplicationBootstrap,OnModuleDestroy {
  private readonly logger=new Logger(ChatDelivery.name);
  private readonly abort=new AbortController();
  private readonly poll:BackgroundPoll;
  private unwatch?:()=>void;
  private worked=false;

  constructor(@Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,@Inject(ChatDirectory) private readonly directory:ChatDirectory,
    @Inject(IssueReader) private readonly reader:IssueReader,@Inject(QueryService) private readonly queries:QueryService,
    @Inject(ChatDeliveryQueue) private readonly queue:ChatDeliveryQueue,@Inject(SecretStore) private readonly secrets:SecretStore,
    @Inject(CHAT_TRANSPORTS) private readonly transports:Partial<Record<ChatProvider,ChatTransport>>) {
    this.poll = new BackgroundPoll(() => this.tick(), {
      idle:{initialMs:300,maxMs:3000},
      onError:() => {
        this.logger.warn('Chat delivery loop failed');
        return 1000;
      },
    });
  }

  onApplicationBootstrap() {
    this.unwatch = this.db.onWork(chatDeliveryWork,() => this.poll.wake());
    this.poll.start(100);
  }

  async onModuleDestroy() {
    this.abort.abort();
    this.unwatch?.();
    await this.poll.stop();
  }

  private async tick() {
    if (!this.worked) {
      const {rows:[next]} = await this.db.pool.query<{waitMs:number}>(`
        SELECT ceil((extract(epoch FROM available_at)-extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"
        FROM chat_deliveries WHERE ${pendingStates} AND available_at<'infinity' ORDER BY available_at,id LIMIT 1`);
      if (!next) return 'idle' as const;
      if (next.waitMs>0) return {idleUntil:next.waitMs};
    }
    this.worked = false;
    this.worked = await this.processOne();
    return this.worked ? 5 : 300;
  }

  private async claim() {
    const {rows:[job]}=await this.db.pool.query<Job>(`WITH head AS (
        SELECT id,state FROM chat_deliveries WHERE ${pendingStates} AND available_at<=statement_timestamp()
        ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE chat_deliveries d SET state=CASE WHEN head.state='sending' THEN 'sending' ELSE 'running' END,
        lease=gen_random_uuid(),available_at=statement_timestamp()+interval '45 seconds',
        attempt_count=attempt_count+CASE WHEN head.state='sending' THEN 0 ELSE 1 END
      FROM head WHERE d.id=head.id RETURNING d.*,head.state AS previous_state`);
    return job;
  }

  async processOne() {
    const job=await this.claim();
    if (!job) return false;
    const signal=AbortSignal.any([this.abort.signal,AbortSignal.timeout(12000)]);
    if (job.previous_state==='sending') await this.finish(job,'uncertain');
    else if (job.attempt_count>retry.length+1) await this.finish(job,'failed');
    else {
      let state:Outcome;
      let seconds=0;
      let unattempted=false;
      try {
        state=await this.deliver(job,signal)?'sent':'skipped';
      } catch (error) {
        if (error instanceof TeamsUncertainError) state='uncertain';
        else if (error instanceof ApiError && error.getStatus()===404) state='skipped';
        else if (error instanceof ChatRateDeferredError) {
          state='retrying';
          seconds=error.retryAfter;
          unattempted=true;
        } else {
          const backoff=retry[job.attempt_count-1];
          state=backoff?'retrying':'failed';
          seconds=Math.max(backoff??0,error instanceof ChatRateLimitError?error.retryAfter:0);
        }
      }
      await this.finish(job,state,seconds,unattempted);
    }
    return true;
  }

  private async finish(job:Job,state:Outcome,seconds=0,unattempted=false) {
    await this.db.transaction(async ({client})=>{
      const result=await client.query(`UPDATE chat_deliveries SET state=$3,lease=NULL,
        available_at=statement_timestamp()+$4*interval '1 second',attempt_count=attempt_count-$5
        WHERE id=$1 AND lease=$2`,[job.id,job.lease,state,seconds,unattempted?1:0]);
      if (result.rowCount && state!=='retrying' && state!=='uncertain') await this.secrets.remove(client,messageSecret(job.id));
    });
  }

  private async admitSend(job:Job,provider:ChatProvider,signal:AbortSignal) {
    signal.throwIfAborted();
    const promote = (client:Connection) => client.query(`
      UPDATE chat_deliveries d SET state=CASE WHEN $3='teams' THEN 'sending' ELSE 'running' END
      WHERE d.id=$1 AND d.lease=$2 AND d.state='running' AND d.available_at>clock_timestamp()
        AND (d.kind NOT IN ('channel','automation') OR d.issue_id IS NULL OR EXISTS (
          SELECT 1 FROM issues WHERE id=d.issue_id AND project_id=d.project_id
            AND deleted_at IS NULL AND security_level_id IS NULL
        )) AND ${commentSource}`,[job.id,job.lease,provider]);
    const result = commentEvent(job.event_type) ? await this.db.transaction(async ({client})=>{
      await this.access.lockPermissionChanges(client,'shared');
      await client.query('SELECT id FROM issues WHERE id=$1 FOR SHARE',[job.issue_id]);
      if (job.kind==='personal') {
        const actor=job.owner_id && await this.directory.actor(job.owner_id,client);
        if (!actor || !job.issue_id || !job.project_id || !await this.access.can(actor,'issue.view',
          {issueId:job.issue_id,projectId:job.project_id},client,'read')) return undefined;
      }
      return promote(client);
    }) : await promote(this.db.pool);
    if (!result?.rowCount) throw new ApiError(404,'NOT_FOUND','Resource not found');
  }

  private async deliver(job:Job,signal:AbortSignal) {
    const conversation=await this.directory.conversation(job.conversation_id);
    const app=await this.directory.installation(conversation.installationId);
    const transport=this.transports[app.provider];
    const maxAge=job.kind==='reply'?5*60_000:7*24*60*60_000;
    if (!transport || !app.connected || Date.now()-job.created_at.getTime()>maxAge) return false;
    if (commentEvent(job.event_type) && !(await this.db.pool.query(
      `SELECT FROM chat_deliveries d WHERE d.id=$1 AND ${commentSource}`,[job.id])).rowCount) return false;
    const message=job.kind==='channel'||job.kind==='automation' ?
      await this.channel(job,app,conversation,transport,signal) : await this.personal(job,conversation);
    if (!message) return false;
    signal.throwIfAborted();
    await transport.send(app,conversation,{text:message.text,url:message.url,language:message.language,deliveryId:job.id},signal,
      ()=>this.admitSend(job,app.provider,signal));
    return true;
  }

  private async personal(job:Job,conversation:ChatConversation):Promise<ChatOutboundContent|null> {
    if (job.kind==='reply' && !conversation.externalUser) return this.queue.stored(job.id);
    if (!conversation.externalUser) return null;
    const actor=job.owner_id ? await this.directory.actor(job.owner_id) : null;
    if (job.owner_id && !actor) return null;
    if (job.link_id) {
      const {rows:[link]}=await this.db.pool.query<{notifications:boolean;security_alerts:boolean}>(`
        SELECT l.notifications AND l.notifications_at<=d.created_at AS notifications,
          l.security_alerts AND l.security_alerts_at<=d.created_at AS security_alerts
        FROM chat_links l JOIN chat_deliveries d ON d.link_id=l.id
        WHERE l.id=$1 AND l.user_id=$2 AND l.conversation_id=$3 AND d.id=$4`,
      [job.link_id,actor?.id,conversation.id,job.id]);
      if (!link || (job.kind==='security' && !link.security_alerts) || (job.kind==='personal' && !link.notifications)) return null;
    } else if (job.kind!=='reply') return null;
    const issue=job.issue_id && actor ? await this.reader.find(actor,{id:job.issue_id}) : null;
    if (job.kind==='reply') {
      const message=await this.queue.stored(job.id);
      if (!message?.proofCode) return message;
      if (!(await this.db.pool.query(`SELECT 1 FROM chat_link_proofs
        WHERE code_hash=$1 AND conversation_id=$2 AND expires_at>statement_timestamp()`,
      [tokenHash(message.proofCode),conversation.id])).rowCount) return null;
      return {text:message.text+' '+message.proofCode,language:message.language};
    }
    const language=actor?.language;
    const words=chatCopy(language);
    if (job.kind==='security') return {text:words.security,language};
    if (issue) return {text:words.issueUpdate+' '+issue.key+' · '+issue.title,url:taskcupIssueUrl(issue.key),language};
    if (!actor || !job.project_id || !await this.access.can(actor,job.event_type?.startsWith('sprint.')?'board.view':'project.view',
      {projectId:job.project_id},undefined,'read')) return null;
    return {text:words.projectUpdate,language,
      url:new URL('/projects/'+job.project_id,process.env.APP_ORIGIN??'http://localhost:5173').toString()};
  }

  private async channel(job:Job,app:ChatInstallationRecord,conversation:ChatConversation,transport:ChatTransport,signal:AbortSignal):Promise<ChatOutboundContent|null> {
    if (!job.project_id || conversation.externalUser) return null;
    const audience=job.kind==='automation' ? await transport.members(app,conversation,signal) : null;
    if (job.kind==='automation' && (!audience?.length || audience.length>200)) return null;
    const projectId=job.project_id;
    const issueId=job.issue_id;
    return this.db.transaction(async ({client})=>{
      const {rows:[dest]}=await client.query<{owner_id:string;query:string;events:string[]}>(`
        SELECT coalesce(s.owner_id,d.owner_id) AS owner_id,s.query,s.events
        FROM chat_deliveries d JOIN chat_project_channels p ON p.project_id=d.project_id AND p.conversation_id=d.conversation_id
        LEFT JOIN chat_subscriptions s ON s.id=d.subscription_id
        LEFT JOIN automation_rules r ON r.id=d.rule_id
        WHERE d.id=$1 AND d.lease=$2 AND
          (d.rule_id IS NULL OR (r.enabled AND NOT r.deleted AND r.version=d.rule_version))`,[job.id,job.lease]);
      if (!dest) return null;
      const owner=await this.directory.actor(dest.owner_id,client);
      if (!owner || !await this.access.can(owner,'chat.manage',{projectId},client)) return null;
      if (job.actor_id) {
        const initiator=await this.directory.actor(job.actor_id,client,false,true);
        if (!initiator || !await this.access.can(initiator,issueId?'issue.view':'project.view',
          {projectId,...(issueId && {issueId})},client,'read')) return null;
      }
      if (issueId) {
        if (!await this.access.can(owner,'issue.view',{projectId,issueId},client,'read')) return null;
        if (!(await client.query(`
          SELECT 1 FROM issues WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL AND security_level_id IS NULL`,
        [issueId,projectId])).rowCount) return null;
      }
      if (audience) {
        if (!await this.automationAudience(client,app.id,projectId,issueId,audience)) return null;
        return this.queue.stored(job.id,client);
      }
      if (!issueId || !job.event_type || !dest.events?.includes(job.event_type)) return null;
      if (dest.query) {
        try {
          if (!(await this.queries.matchingIssues(client,owner,dest.query,[projectId],issueId,1)).length) return null;
        } catch (error) {
          if (error instanceof ApiError && error.getStatus()===400) return null;
          throw error;
        }
      }
      const issue=await this.reader.find(owner,{id:issueId},client);
      return {text:chatCopy(owner.language).channelUpdate+' '+issue.key,url:taskcupIssueUrl(issue.key),language:owner.language};
    });
  }

  private async automationAudience(client:Connection,installationId:string,projectId:string,issueId:string|null,audience:string[]) {
    const external=[...new Set(audience)];
    const identities=await client.query<{user_id:string}>(`
      SELECT l.user_id FROM chat_links l JOIN users u ON u.id=l.user_id AND u.active
      WHERE l.installation_id=$1 AND l.external_user=ANY($2::text[])`,[installationId,external]);
    const readers=identities.rows.map(row=>row.user_id);
    if (readers.length!==external.length) return false;
    if (issueId) return (await this.access.readersOfIssue({projectId,issueId},readers,client)).length===readers.length;
    for (const id of readers) {
      const person=await this.directory.actor(id,client);
      if (!person || !await this.access.can(person,'project.view',{projectId},client,'read')) return false;
    }
    return true;
  }
}
