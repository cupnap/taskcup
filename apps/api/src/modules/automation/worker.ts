import {commentVisibilityError,unavailableCommentCode,type CommentSource} from './comment-policy';
import {restoreAgentCheckpoint} from './agent-checkpoint';
import {admittedAccount} from '../../core/selectable-people';
import {HttpException,Inject,Injectable,Logger} from '@nestjs/common';
import {type AutomationRule,type AutomationRun} from '@taskcup/shared';
import {ZodError} from 'zod';
import {AccessService,ApiError,Database,type Transaction} from '../../core';
import {withWorkflowChecks} from '../../core/workflow-checks';
import {lockIssueConfiguration} from '../../core/issue-configuration';
import {TransferWorker} from '../../core/transfer-worker';
import {workflowSecurityMutationsInScope} from '../workflow';
import {RuleInterpreter,type RuleEvent,type ExecutionProgress,type RuleCheckpoint} from './interpreter';
import {trackPermissionPeople} from '../../core/permission-reads';
import {withScopedPermissionSnapshot} from '../../core/permission-snapshot';
import {activeRuleOwner} from './owner';
import {automationDeferredResult} from './registry';
import {ruleColumns} from './rules';
import {AutomationEvents} from './triggers';
import {AutomationUsage,executionLimit} from './usage';
import {AutomationOutgoing} from './outgoing';
import {automationQueueHead,automationQueueOwner,automationRunQueue,markRunDispatched} from './project-queue';
import {activateLegacyRun,legacyRunQueueReady} from './queue-backfill';

type Job=RuleEvent & {id:string;ruleId:string;version:number;attempts:number;checkpoint:RuleCheckpoint|null;
  steps:number;trace:AutomationRun['trace'];chainDepth:number};
type Outcome=Exclude<AutomationRun['status'],'queued'>;
const approvalJob = (context: Job['context'], issueId: string | null) =>
  Boolean(issueId && context.event === 'workflow.approval.required');
const retryIsolation = new Error('Automation job requires a different transaction isolation level');
const selectJob=`WITH ${automationRunQueue}
  SELECT id,rule_id AS "ruleId",rule_version AS version,issue_id AS "issueId",project_id AS "projectId",
  initiator_id AS "initiatorId",context,attempts,checkpoint,steps,trace,chain_depth AS "chainDepth"
  FROM next`;

function failure(error:unknown) {
  if(error instanceof ZodError)return 'INVALID_INPUT';
  if(!(error instanceof HttpException))return null;
  if(error instanceof ApiError){
    const body=error.getResponse() as {error:{code:string}};
    if(['AUTOMATION_DELIVERY_REJECTED','AUTOMATION_DELIVERY_UNAVAILABLE','AUTOMATION_DELIVERY_UNCERTAIN','AUTOMATION_DELIVERY_CANCELED'].includes(body.error.code))
      return body.error.code;
    if(error.getStatus()<500 && ['AUTOMATION_LIMIT','AUTOMATION_MAIL_LIMIT','AUTOMATION_ACTION','AUTOMATION_TARGET','AUTOMATION_EXPRESSION',
      'AUTOMATION_COMMENT_VISIBILITY','FORBIDDEN','NOT_FOUND','INVALID_INPUT','PROJECT_ARCHIVED','CONFLICT'].includes(body.error.code))return body.error.code;
  }
  return error.getStatus()<500?'ACTION_REJECTED':null;
}

@Injectable()
export class AutomationWorker extends TransferWorker {
  private tickTail=Promise.resolve(false);
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(RuleInterpreter) private readonly interpreter:RuleInterpreter,@Inject(AutomationEvents) private readonly events:AutomationEvents,
    @Inject(AutomationUsage) private readonly usage:AutomationUsage,@Inject(AutomationOutgoing) private readonly outgoing:AutomationOutgoing) {
    super({busyMs:0,idleMs:250,maxIdleMs:5000,retryMs:1000,wakeOn:{db,queue:'automation_runs'}});
  }

  protected transferBatch() { return this.tick(); }
  protected transferFailed() {
    Logger.warn('Automation queue unavailable',AutomationWorker.name);
  }

  tick() {
    const tick=this.tickTail.then(()=>this.advance());
    this.tickTail=tick.catch(()=>false);
    return tick;
  }

  private async advance() {
    const {rows:[pending]}=await this.db.pool.query<{waitMs:number}>(`
      SELECT greatest(0,ceil(extract(epoch FROM ready_at-statement_timestamp())*1000))::double precision AS "waitMs"
      FROM automation_runs WHERE status='queued' AND ready_at<'infinity' ORDER BY ready_at,id LIMIT 1`);
    if (!pending) return false;
    this.limitIdle(pending.waitMs);
    if (pending.waitMs>0) return false;
    const activated = !legacyRunQueueReady() && await this.db.transaction(({client})=>activateLegacyRun(client));
    const {rows:[next]} = await this.db.pool.query<{context:Job['context'];issue_id:string|null}>(
      `WITH ${automationQueueHead} SELECT context,issue_id FROM next`);
    if (!next) return activated;
    return this.runNext(approvalJob(next.context,next.issue_id),activated);
  }

  private async runNext(readCommitted:boolean,activated:boolean,canRetry=true):Promise<boolean> {
    let claimed:Job|undefined;
    let usageProject:string|null=null;
    let progress:ExecutionProgress={acted:false,trace:[]};
    try {
      return await withWorkflowChecks(this.db,()=>this.db.transaction(async tx=>{
        if (!readCommitted) await tx.client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const {rows:[job]}=await tx.client.query<Job>(selectJob);
        claimed=job;
        progress={acted:false,trace:[]};
        if(!job)return activated;
        if (approvalJob(job.context, job.issueId) !== readCommitted) throw retryIsolation;
        await lockIssueConfiguration(tx.client);
        const {rows:[plan]}=await tx.client.query<{steps:AutomationRule['steps'];projectIds:string[]|null}>(`
          SELECT steps,project_ids AS "projectIds" FROM automation_rules
          WHERE id=$1 AND enabled AND NOT deleted AND version=$2`,[job.ruleId,job.version]);
        const mayTransition=plan?.steps.some(step=>step.kind==='transition' ||
          ((step.kind==='create'||step.kind==='edit') && Object.hasOwn(step.fields,'statusId')));
        const editsSecurity=plan?.steps.some(step=>step.kind==='edit' && Object.hasOwn(step.fields,'securityLevelId'));
        const locksSecurity=editsSecurity || (mayTransition && await workflowSecurityMutationsInScope(
          tx.client,plan?.projectIds??null));
        if (locksSecurity) await this.access.lockPermissionChanges(tx.client,'exclusive');
        const approval = readCommitted && job.issueId ? await this.prepareApproval(tx,job,job.issueId) : undefined;
        if (!approval && !locksSecurity) await this.access.lockPermissionChanges(tx.client,'shared');
        const {rows:[rule]}=await tx.client.query<AutomationRule>(`SELECT ${ruleColumns} FROM automation_rules
          WHERE id=$1 AND enabled AND NOT deleted AND version=$2 FOR NO KEY UPDATE`,[job.ruleId,job.version]);
        if(!rule || (rule.scope.kind==='projects' && job.projectId!==null && !rule.scope.projectIds.includes(job.projectId))){
          await this.finish(tx,job,'skipped','RULE_CHANGED',job.steps,job.trace);
          return true;
        }
        usageProject=job.projectId;
        const {rows:[person]}=await tx.client.query<{id:string;sysadmin:boolean}>(`SELECT id,sysadmin FROM users
          WHERE id=$1 AND ${admittedAccount('users')} FOR SHARE`,[rule.actorId]);
        const owner=await activeRuleOwner(tx,this.access,{id:rule.id,ownerId:rule.ownerId,
          projectIds:rule.scope.kind==='projects'?rule.scope.projectIds:null});
        if (!owner) {
          await this.finish(tx,job,person?'skipped':'failed',person?'AUTOMATION_OWNER_ACCESS':'AUTOMATION_ACTOR_INACTIVE',job.steps,job.trace);
          return true;
        }
        if(!person)throw new ApiError(403,'FORBIDDEN','Rule actor unavailable');
        const actor={...person,sessionId:''};
        const context=await this.events.context(actor,job.issueId,job.context,job.initiatorId,tx.client,owner,job.checkpoint?.deletedIssueIds,true,approval);
        if(!context){
          let source=job.context.commentSource as CommentSource|undefined;
          if (source && owner.id!==actor.id) {
            const ownerView=await this.events.context(owner,job.issueId,job.context,job.initiatorId,tx.client,owner,
              job.checkpoint?.deletedIssueIds,true,approval);
            source=ownerView?.commentSource??source;
            job.context.commentSource=source;
          }
          const restricted=source?.commentAccess || source?.commentNextAccess || source?.commentRunAccess;
          await this.finish(tx,job,'skipped',restricted?unavailableCommentCode:'SOURCE_UNAVAILABLE',job.steps,job.trace);
          return true;
        }
        if (context.commentSource) job.context.commentSource=context.commentSource;
        job.checkpoint=restoreAgentCheckpoint(job.checkpoint,job.context.agentContinuation);
        if (job.context.agentContinuation!==undefined && !job.checkpoint) {
          await this.finish(tx,job,'failed','AUTOMATION_AGENT_FAILED');
          return true;
        }
        if (context.commentAudiences?.length && (job.checkpoint?.agent || job.checkpoint?.external))
          throw commentVisibilityError();
        let response;
        if(job.checkpoint?.external) {
          response=await this.outgoing.consume(tx,job.id);
          if(!response){
            await tx.client.query("UPDATE automation_runs SET ready_at='infinity' WHERE id=$1",[job.id]);
            return true;
          }
          delete job.checkpoint.external;
        }
        const agent = job.checkpoint?.agent;
        const agentAnswer = agent ? await automationDeferredResult(this.db,tx,job.id,agent.sessionId,owner) : undefined;
        if (agentAnswer === null) {
          await this.finish(tx,job,'failed','AUTOMATION_AGENT_FAILED');
          return true;
        }
        const newExecution=job.steps===0;
        const result=await this.interpreter.execute(tx,rule,actor,{...job,context},500-job.trace.length,partial=>{progress=partial;},{
          checkpoint:job.checkpoint??undefined,response,agentAnswer,
          admit:newExecution?async()=>{if(!await this.usage.canStart(tx,usageProject))throw executionLimit();}:undefined,
          prepare:step=>this.outgoing.prepare(tx,{...step,runId:job.id,rule},step.name,step.config),
        });
        const steps=result.matched || job.steps ? Number(newExecution)+result.steps : 0;
        if(!await this.usage.tryCharge(tx,steps,usageProject,newExecution))throw executionLimit();
        const trace=[...job.trace,...result.trace];
        if(result.pause && result.checkpoint){
          const seconds='seconds' in result.pause?result.pause.seconds:null;
          await tx.client.query(`UPDATE automation_runs SET checkpoint=$2,steps=$3,trace=$4,attempts=0,
            ready_at=CASE WHEN $5::int IS NULL THEN 'infinity' ELSE clock_timestamp()+$5*interval '1 second' END WHERE id=$1`,
          [job.id,JSON.stringify(result.checkpoint),job.steps+steps,JSON.stringify(trace),seconds]);
          await tx.client.query('INSERT INTO automation_run_commits(writer_xid,run_id,chain_depth) VALUES(pg_current_xact_id(),$1,$2)',
            [job.id,job.chainDepth]);
        }else{
          await this.finish(tx,job,result.matched || job.steps?'success':'skipped',null,steps,trace);
        }
        return true;
      }));
    }catch(error){
      if (error === retryIsolation)
        // The unlocked head can differ from the job SKIP LOCKED picks.
        // Start a new transaction in the selected job's isolation mode.
        return canRetry ? this.runNext(!readCommitted,activated,false) : true;
      const job=claimed;
      if(!job)throw error;
      const code=failure(error);
      // The action transaction, including its outbox and history, has rolled back.
      // Another replica may already have completed this job before the failure is recorded.
      return this.db.transaction(async tx=>{
        await tx.client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await tx.client.query(markRunDispatched,[automationQueueOwner(job.projectId)]);
        const {rowCount}=await tx.client.query(`SELECT FROM automation_runs WHERE id=$1 AND status='queued' AND attempts=$2 AND steps=$3
          FOR UPDATE SKIP LOCKED`,
          [job.id,job.attempts,job.steps]);
        if(!rowCount)return true;
        if(code || job.attempts>=4){
          const limited=code==='AUTOMATION_LIMIT';
          const completed=progress.trace.filter(step=>step.outcome==='completed').length;
          const steps=code && !limited && progress.acted ? Number(job.steps===0)+completed : 0;
          const fits=await this.usage.tryCharge(tx,steps,usageProject,job.steps===0);
          const trace=progress.trace.map(step=>({...step,outcome:step.outcome==='completed'?'rolledBack' as const:'failed' as const}));
          // Creations in the failed transaction have no surviving ID to authorize or link.
          const ids=trace.flatMap(entry=>entry.issueId?[entry.issueId]:[]);
          if(ids.length){
            const {rows}=await tx.client.query<{id:string}>('SELECT id FROM issues WHERE id=ANY($1)',[ids]);
            const existing=new Set(rows.map(row=>row.id));
            for(const entry of trace) if(entry.issueId && !existing.has(entry.issueId))entry.issueId=null;
          }
          const recorded=[...job.trace];
          if (job.checkpoint?.external && recorded.length) {
            const last=recorded.at(-1)!;
            recorded[recorded.length-1]={...last,outcome:'failed'};
          }
          await this.finish(tx,job,limited || !fits?'limited':'failed',fits?code??'EXECUTION_FAILED':'AUTOMATION_LIMIT',fits?steps:0,[...recorded,...trace]);
        }else{
          await tx.client.query(`UPDATE automation_runs SET attempts=attempts+1,ready_at=clock_timestamp()+$2*interval '1 second' WHERE id=$1`,
            [job.id,2**job.attempts]);
        }
        return true;
      });
    }
  }

  private async prepareApproval({client}:Transaction,job:Job,issueId:string) {
    return withScopedPermissionSnapshot(client, async () => {
      const value=await this.events.approvalValues(client,job.context,issueId,job.initiatorId);
      const approvers = value && 'addedApprovers' in value ? value.addedApprovers : [];
      trackPermissionPeople(client, {issueId, projectId:job.projectId ?? undefined}, approvers);
      return {value};
    });
  }

  private async finish(tx:Transaction,job:Job,status:Outcome,code:string|null,steps=0,trace=job.trace) {
    await tx.client.query(`UPDATE automation_runs SET status=$2,code=$3,steps=$4,trace=$5,
      context=jsonb_strip_nulls(jsonb_build_object('commentSource',$6::jsonb)),checkpoint=NULL,
      finished_at=clock_timestamp(),writer_xid=pg_current_xact_id() WHERE id=$1`,[job.id,status,code,job.steps+steps,JSON.stringify(trace),JSON.stringify(job.context.commentSource??null)]);
    const {rows:[rule]}=await tx.client.query<{project_id:string|null}>('SELECT project_id FROM automation_rules WHERE id=$1',[job.ruleId]);
    tx.publish({type:'automation.run.finished',payload:{ruleId:job.ruleId,runId:job.id,status,
      projectId:rule?.project_id??undefined,issueId:rule?.project_id ? job.issueId??undefined : undefined}});
  }
}
