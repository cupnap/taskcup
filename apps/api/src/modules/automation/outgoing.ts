import {randomUUID} from 'node:crypto';
import {Inject,Injectable,Logger,Module,type OnModuleInit} from '@nestjs/common';
import type {Actor,AutomationRule,Issue} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database,intersectReadScopes,visibleIssues,wakeWorkOnCommit,type Transaction} from '../../core';
import {fairQueueCtes} from '../../core/fair-queue';
import {siteOutbound} from '../../core/outbound';
import {admittedAccount} from '../../core/selectable-people';
import {TransferWorker} from '../../core/transfer-worker';
import {MailNotices,featureModule as MailModule} from '../mail';
import {SecretStore,SecretsModule} from '../secrets';
import {VcsBranchWriter,featureModule as VcsModule} from '../vcs';
import {AutomationEvents,AutomationTriggersModule} from './triggers';
import {type OutgoingName,type OutgoingAction,parseOutgoing,outgoingRequiresCredential} from './outgoing-config';
import {AdminOutgoingCredentials,ProjectOutgoingCredentials,AutomationOutgoingCredentials} from './outgoing-credentials';
import {DeliveryFailure,performHttp,type DeliveryCode,rejected,replaySafeRequest} from './outgoing-providers';
import {automationMailBody,enqueueAutomationMail,outgoingMailNotice} from './outgoing-mail';
import {issueAutomationChain,requireExternalAutomationWebhook} from './webhook-chain';
import {reserveAutomationMail} from './mail-budget';

type Connection=Pick<PoolClient,'query'>;
type Prepare={runId:string;rule:AutomationRule;stepIndex:number;actor:Actor;owner:Actor;
  issue:Omit<Issue,'actions'>|null;projectId:string|null;sourceIssueIds?:readonly string[]};
type Job={id:string;run_id:string;name:OutgoingName;step:number;project_id:string|null;issue_id:string|null;
  source_issue_ids:string[];credential_revision:string|null;state:'queued'|'preparing'|'sending'|'waiting_mail'|'success'|'failed';
  attempts:number;code:DeliveryCode|null};
type Origin={ruleId:string;ruleVersion:number;projects:string[]|null;
  actorId:string;ownerId:string;issueId:string|null;context:Record<string,unknown>;initiatorId:string|null;deletedIssueIds:string[]|null};
const payloadRef=(id:string)=>({namespace:'automation.outgoing.payload',reference:id});
const resultRef=(id:string)=>({namespace:'automation.outgoing.result',reference:id});
const canceled=()=>new DeliveryFailure('AUTOMATION_DELIVERY_CANCELED');
const unavailable=()=>new DeliveryFailure('AUTOMATION_DELIVERY_UNAVAILABLE');
const replicaDeliveryLimit=16;
const projectDeliveryLimit=2;
const pendingDelivery="j.state IN ('queued','preparing','sending','waiting_mail')";
const readyDelivery=pendingDelivery+' AND j.next_at<=statement_timestamp()';
const deliveryQueue=fairQueueCtes({
  table:'automation_outgoing_jobs',owners:'automation_outgoing_queue_owners',ownerColumn:'queue_owner',
  dispatchSequence:'automation_outgoing_dispatch_seq',ready:readyDelivery,orderBy:'j.next_at,j.id',skipLockedOwner:true,
  ownerAvailable:`(SELECT count(*) FROM automation_outgoing_jobs active
    WHERE active.queue_owner=o.queue_owner AND active.state IN ('preparing','sending')
      AND active.next_at>statement_timestamp())<${projectDeliveryLimit}`,
});

@Injectable()
export class AutomationOutgoing extends TransferWorker implements OnModuleInit {
  private readonly deliveries=new Set<Promise<void>>();
  private unsubscribe?:()=>void;

  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(SecretStore) private readonly secrets:SecretStore,@Inject(AutomationOutgoingCredentials) private readonly credentials:AutomationOutgoingCredentials,
    @Inject(AutomationEvents) private readonly events:AutomationEvents,@Inject(MailNotices) private readonly notices:MailNotices,
    @Inject(VcsBranchWriter) private readonly branches:VcsBranchWriter) {
    super({busyMs:0,idleMs:250,maxIdleMs:5000,retryMs:1000,wakeOn:{db,queue:'automation_outgoing_jobs'}});
  }

  onModuleInit() {
    this.unsubscribe=this.notices.register(outgoingMailNotice,(person,id)=>this.db.transaction(async ({client})=>{
      const job=await this.mailJob(client,id);
      if (!job || !await this.admission(client,job,person)) return;
      const action=await this.payload(client,job.id);
      if (action?.name==='automation.email') return automationMailBody(action.config);
    }),async (person,id,client)=>{
      const job=await this.mailJob(client,id);
      return !!job && !!await this.admission(client,job,person,true);
    });
  }

  override async onModuleDestroy() {
    await super.onModuleDestroy();
    await Promise.allSettled(this.deliveries);
    this.unsubscribe?.();
  }

  async prepare(tx:Transaction,context:Prepare,name:OutgoingName,renderedConfig:Readonly<Record<string,string>>) {
    const action=parseOutgoing(name,renderedConfig);
    const {runId,rule,stepIndex,actor,owner,projectId,issue,sourceIssueIds=[]}=context;
    const credentialRevision=await this.credentials.revision(tx.client,rule.id,stepIndex,rule.version);
    if (outgoingRequiresCredential(name) && !credentialRevision)
      throw new ApiError(400,'AUTOMATION_DELIVERY_REJECTED','The outgoing action credential is missing');
    const id=randomUUID();
    let state='queued';
    if (action.name==='automation.email') {
      automationMailBody(action.config);
      await enqueueAutomationMail(tx.client,this.access,id,action.config,actor,owner,projectId,issue,
        count=>reserveAutomationMail(tx.client,id,runId,rule.id,projectId,count));
      state='waiting_mail';
    }
    await this.secrets.put(tx.client,payloadRef(id),JSON.stringify(action));
    await tx.client.query(`INSERT INTO automation_outgoing_jobs(id,run_id,name,step,project_id,issue_id,source_issue_ids,credential_revision,state)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,runId,name,stepIndex,projectId,issue?.id??null,[...new Set(sourceIssueIds)],credentialRevision,state]);
    wakeWorkOnCommit(tx.client,'automation_outgoing_jobs');
  }

  async consume(tx:Transaction,runId:string):Promise<Record<string,unknown>|null> {
    const {rows:[job]}=await tx.client.query<Job>('SELECT * FROM automation_outgoing_jobs WHERE run_id=$1',[runId]);
    if (!job || !['success','failed'].includes(job.state)) return null;
    if (job.code) throw new ApiError(400,job.code,'Outgoing automation action did not complete');
    const result=await this.secrets.read(tx.client,resultRef(job.id));
    await tx.client.query('DELETE FROM automation_outgoing_jobs WHERE id=$1',[job.id]);
    return result?JSON.parse(result) as Record<string,unknown>:{};
  }

  protected transferBatch() { return this.tick(); }
  protected transferFailed() {
    Logger.warn('Automation outgoing queue unavailable',AutomationOutgoing.name);
  }

  async tick() {
    if (this.transferSignal.aborted || this.deliveries.size>=replicaDeliveryLimit) return false;
    const {rows:[pending]}=await this.db.pool.query<{waitMs:number}>(`
      SELECT greatest(0,ceil(extract(epoch FROM j.next_at-statement_timestamp())*1000))::double precision AS "waitMs"
      FROM automation_outgoing_jobs j WHERE ${pendingDelivery} ORDER BY j.next_at,j.id LIMIT 1`);
    if (!pending) return false;
    this.limitIdle(pending.waitMs);
    if (pending.waitMs>0) return false;
    const job=await this.db.transaction(async ({client})=>{
      // A changed owner row forces a fresh snapshot of its live leases before another claim.
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const {rows:[claimed]}=await client.query<Job>(`WITH ${deliveryQueue}
        UPDATE automation_outgoing_jobs j SET state=CASE WHEN j.state='queued' THEN 'preparing' ELSE j.state END,
        attempts=j.attempts+CASE WHEN next.state IN ('queued','preparing') THEN 1 ELSE 0 END,
        next_at=clock_timestamp()+interval '45 seconds' FROM next WHERE j.id=next.id RETURNING j.*`);
      return claimed;
    });
    if (!job) return false;
    const delivery=this.process(job).catch(()=>{
      Logger.warn('Automation outgoing queue could not record an outcome',AutomationOutgoing.name);
    }).finally(()=>{
      this.deliveries.delete(delivery);
      this.wake();
    });
    this.deliveries.add(delivery);
    return true;
  }

  private async process(job:Job) {
    if (job.state==='sending') {
      const action=await this.payload(this.db.pool,job.id);
      const retry=action?.name==='automation.request' && replaySafeRequest(action.config)?0:undefined;
      await this.finish(job,{error:new DeliveryFailure('AUTOMATION_DELIVERY_UNCERTAIN',retry)});
      return;
    }
    if (job.state==='waiting_mail') {
      const mail=await this.readMailOutcome(job);
      if (!mail) return;
      await this.finish(job,mail);
      return;
    }
    let result:Record<string,unknown>;
    try {
      const prepared=await this.db.transaction(async ({client})=>{
        await this.access.lockPermissionChanges(client,'shared');
        const live=await this.admission(client,job,undefined,true);
        if (!live) throw canceled();
        const action=await this.payload(client,job.id);
        if (!action) throw canceled();
        const credential=job.credential_revision?await this.credentials.read(client,job.credential_revision):null;
        if (job.credential_revision && !credential) throw canceled();
        const branch=action.name==='automation.create-branch' && job.project_id
          ? await this.branches.target(client,live.actors,job.project_id,job.issue_id,action.config.repositoryId) : null;
        if (action.name==='automation.request') await requireExternalAutomationWebhook(client,action.config.url);
        const {rows:[claimed]}=await client.query<{depth:number}>(`UPDATE automation_outgoing_jobs j
          SET state='sending',next_at=clock_timestamp()+interval '45 seconds'
          FROM automation_runs r WHERE r.id=j.run_id AND j.id=$1 AND j.state='preparing' AND j.attempts=$2
          RETURNING r.chain_depth AS depth`,[job.id,job.attempts]);
        if (!claimed) throw canceled();
        const chainProof=action.name==='automation.request'?await issueAutomationChain(this.db,client,job.id,claimed.depth):undefined;
        return {action,credential,branch,chainProof};
      });
      if (this.transferSignal.aborted) throw new DeliveryFailure('AUTOMATION_DELIVERY_UNAVAILABLE',0);
      const signal=AbortSignal.any([this.transferSignal,AbortSignal.timeout(30_000)]);
      const {action,credential,branch,chainProof}=prepared;
      if (action.name==='automation.create-branch') {
        if (!branch) throw rejected();
        result={createdBranch:await this.branches.create(branch,action.config.branch,action.config.base,signal)};
      } else if (action.name==='automation.email') throw rejected();
      else result=await performHttp(siteOutbound(this.db.pool),action,job.id,credential,signal,chainProof);
    } catch (error) {
      if (!(error instanceof DeliveryFailure) && !(error instanceof ApiError)) throw error;
      let failure:DeliveryFailure;
      if (error instanceof DeliveryFailure) failure=error;
      else if (error.getStatus()>=500) failure=new DeliveryFailure('AUTOMATION_DELIVERY_UNCERTAIN');
      else failure=rejected();
      await this.finish(job,{error:failure});
      return;
    }
    await this.finish(job,{result});
  }

  private async finish(job:Job,outcome:{result:Record<string,unknown>}|{error:DeliveryFailure}) {
    const retry='error' in outcome?outcome.error.retryAfter:undefined;
    if (retry!==undefined && job.attempts<5) {
      await this.db.pool.query(`UPDATE automation_outgoing_jobs SET state='queued',next_at=clock_timestamp()+$3*interval '1 second'
        WHERE id=$1 AND attempts=$2 AND state='sending'`,[job.id,job.attempts,this.transferSignal.aborted?0:retry]);
      return;
    }
    await this.db.transaction(async ({client})=>{
      const run=await client.query("SELECT id FROM automation_runs WHERE id=$1 AND status='queued' FOR UPDATE",[job.run_id]);
      if (!run.rowCount) return;
      const code='error' in outcome?outcome.error.code:null;
      const {rowCount}=await client.query(`UPDATE automation_outgoing_jobs SET state=$3,code=$4
        WHERE id=$1 AND attempts=$2 AND state IN ('preparing','sending','waiting_mail')`,[job.id,job.attempts,code?'failed':'success',code]);
      if (!rowCount) return;
      await this.secrets.remove(client,payloadRef(job.id));
      if ('result' in outcome) await this.secrets.put(client,resultRef(job.id),JSON.stringify(outcome.result));
      await client.query('UPDATE automation_runs SET ready_at=clock_timestamp() WHERE id=$1',[job.run_id]);
      wakeWorkOnCommit(client,'automation_runs');
    });
  }

  private async payload(client:Connection,id:string) {
    const raw=await this.secrets.read(client,payloadRef(id));
    return raw?JSON.parse(raw) as OutgoingAction:null;
  }

  private async mailJob(client:Connection,id:string) {
    return (await client.query<Job>("SELECT * FROM automation_outgoing_jobs WHERE id=$1 AND state='waiting_mail'",[id])).rows[0];
  }

  private async readMailOutcome(job:Job):Promise<{result:Record<string,unknown>}|{error:DeliveryFailure}|undefined> {
    if (!await this.db.transaction(({client})=>this.admission(client,job))) return {error:canceled()};
    const {rows}=await this.db.pool.query<{state:string}>(`SELECT state FROM mail_delivery WHERE notice_template=$1 AND notice_reference=$2`,
      [outgoingMailNotice,job.id]);
    if (rows.some(row=>['queued','preparing','retry','sending'].includes(row.state))) {
      await this.db.pool.query("UPDATE automation_outgoing_jobs SET next_at=clock_timestamp()+interval '1 second' WHERE id=$1 AND state='waiting_mail'",[job.id]);
      return;
    }
    if (rows.some(row=>row.state==='uncertain')) return {error:new DeliveryFailure('AUTOMATION_DELIVERY_UNCERTAIN')};
    if (rows.some(row=>row.state==='failed')) return {error:unavailable()};
    if (rows.some(row=>row.state==='sent')) return {result:{}};
    return {error:canceled()};
  }

  private async admission(client:PoolClient,job:Job,recipient?:Actor,lock=false) {
    const {rows:[origin]}=await client.query<Origin>(`SELECT r.rule_id AS "ruleId",r.rule_version AS "ruleVersion",
      r.issue_id AS "issueId",r.context,r.initiator_id AS "initiatorId",r.checkpoint->'deletedIssueIds' AS "deletedIssueIds",d.project_ids AS projects,
      d.actor_id AS "actorId",d.owner_id AS "ownerId" FROM automation_runs r JOIN automation_rules d ON d.id=r.rule_id
      WHERE r.id=$1 AND r.status='queued' AND d.version=r.rule_version AND NOT d.deleted AND d.enabled ${lock?'FOR SHARE OF d':''}`,[job.run_id]);
    if (!origin || (job.project_id && origin.projects && !origin.projects.includes(job.project_id))) return;
    const people=[...new Set([origin.actorId,origin.ownerId])].sort();
    const {rows}=await client.query<Actor>(`SELECT id,sysadmin,'' AS "sessionId" FROM users
      WHERE id=ANY($1) AND ${admittedAccount('users')} ORDER BY id ${lock?'FOR SHARE':''}`,[people]);
    const actor=rows.find(row=>row.id===origin.actorId),owner=rows.find(row=>row.id===origin.ownerId);
    if (!actor || !owner) return;
    const removed=origin.deletedIssueIds??[];
    if (job.project_id && lock) await this.access.lockProjectArchive(client,job.project_id);
    if (lock) {
      const ids=[...new Set([...job.source_issue_ids,...removed,job.issue_id,origin.issueId].filter(id=>id!==null))];
      if (ids.length) await client.query('SELECT id FROM issues WHERE id=ANY($1) ORDER BY id FOR SHARE',[ids]);
    }
    const currentCredential=await this.credentials.revision(client,origin.ruleId,job.step,origin.ruleVersion);
    if (currentCredential!==job.credential_revision) return;
    const source=await this.events.context(actor,origin.issueId,origin.context,origin.initiatorId,client,owner,removed);
    if (!source || source.commentAudiences?.length) return;
    if (recipient && !(await this.events.context(recipient,origin.issueId,origin.context,origin.initiatorId,client,recipient,removed))) return;
    const actors=actor.id===owner.id?[actor]:[actor,owner];
    const readers=recipient && !people.includes(recipient.id)?[...actors,recipient]:actors;
    if (job.project_id) {
      if (await this.access.isProjectArchived(job.project_id,client)) return;
      const inactive=job.issue_id===origin.issueId && origin.context.event==='issue.deleted'?true:undefined;
      for (const reader of readers)
        if (!await this.access.can(reader,job.issue_id?'issue.view':'project.view',
          {projectId:job.project_id,issueId:job.issue_id??undefined,inactive},client,'read')) return;
    }
    const ids=job.source_issue_ids.filter(id=>id!==origin.issueId);
    const canRead=async (source:readonly string[],includeInactive=false)=>{
      const [first,...others]=readers;
      const scope=others.reduce<{sql:string;values:readonly unknown[]}>((a,reader)=>
        intersectReadScopes(a,visibleIssues(this.access,reader,includeInactive)),visibleIssues(this.access,first!,includeInactive));
      const {rowCount}=await client.query(`SELECT id FROM (${scope.sql}) v WHERE id=ANY($${scope.values.length+1})`,[...scope.values,source]);
      return rowCount===source.length;
    };
    if (ids.length && !await canRead(ids)) return;
    // Rendered payloads can still contain values captured before a rule deleted a source.
    if (removed.length && !await canRead(removed,true)) return;
    return {actors};
  }
}

@Module({imports:[SecretsModule,MailModule,VcsModule,AutomationTriggersModule],
  controllers:[ProjectOutgoingCredentials,AdminOutgoingCredentials],
  providers:[AutomationOutgoing,AutomationOutgoingCredentials],exports:[AutomationOutgoing]})
export class AutomationOutgoingModule {}
export {isAutomationOutgoing,validateAutomationOutgoing} from './outgoing-config';
