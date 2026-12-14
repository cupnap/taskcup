import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {documentToText,documentVersion,type Actor,type AgentContextAction,type AiJob,type AiJobInput,type RichDocument} from '@taskcup/shared';
import {AccessService,ApiError,Database,EventBus} from '../../core';
import {siteOutbound} from '../../core/outbound';
import {AiActionFailure,AiTaskBusy,AiConfiguration,AiJobs,AiTasks,aiBadResult,aiContextChanged,aiTextResult,type AiConnection} from '../ai';
import {IssueActivity,IssueReader,presentText} from '../issues';
import {actionBody,actionFields} from './action-fields';
import {AgentProfiles,requireAgentCredential} from './profiles';
import {SecretCheckBusy} from './secret-scanner';
import {AgentSessions} from './sessions';

type Input=Extract<AiJobInput,{feature:'agent'}>;

const answerLength=12000;
const actionBodyLimit=32768;
const checked=<T>(check:Promise<T>)=>check.catch(error=>{
  throw error instanceof SecretCheckBusy ? new AiTaskBusy() : error;
});
const contextActionMs=12_000;
const malformed=(answer:string)=>answer.length>answerLength || /[\0\p{Cs}]/u.test(answer);


@Injectable()
export class AgentRuntime implements OnModuleInit,OnModuleDestroy {
  private unsubscribe?:()=>void;
  private readonly outbound: ReturnType<typeof siteOutbound>;

  constructor(@Inject(Database) private readonly db:Database,
    @Inject(EventBus) private readonly bus:EventBus,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(AiConfiguration) private readonly settings:AiConfiguration,
    @Inject(AiJobs) private readonly jobs:AiJobs,
    @Inject(AiTasks) tasks:AiTasks,
    @Inject(AgentProfiles) private readonly profiles:AgentProfiles,
    @Inject(AgentSessions) private readonly sessions:AgentSessions,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(IssueActivity) private readonly activity:IssueActivity) {
    this.outbound=siteOutbound(db.pool);
    tasks.register('agent',(actor,input,client)=>this.prepare(actor,input,client),async(actor,input,_context,client)=>{
      await this.authorize(actor,input,client);
    });
    tasks.registerDeferredActor('agent',async(ownerId,jobId,input,client)=>{
      const session=await this.sessions.runtimeCandidate(client,input.sessionId,undefined);
      if (!session || session.ownerId!==ownerId || session.jobId!==jobId || session.version!==input.version) return null;
      return (await this.sessions.runtimeActors(client,session)).owner;
    });
  }

  onModuleInit() {
    this.unsubscribe=this.bus.subscribe(async event=>{
      if (event.type==='ai.job.finished') await this.finish(event.payload.id,event.payload.success,event.payload.error);
    },{mode:'durable',name:'ai-agents.finish',types:['ai.job.finished']});
  }

  onModuleDestroy() { this.unsubscribe?.(); }

  private async authorize(actor:Actor,input:Input,client:AiConnection) {
    const session=await this.sessions.runtimeCandidate(client,input.sessionId,undefined);
    if (!session || session.ownerId!==actor.id || session.version!==input.version) throw aiContextChanged();
    await this.sessions.runtimeActors(client,session);
    return session;
  }

  private async prepare(actor:Actor,input:Input,client:AiConnection) {
    const session=await this.authorize(actor,input,client);
    const issue=await this.reader.find(actor,{id:session.issueId},client);
    const {messages}=await this.sessions.content(client,session.id);
    const profile=await this.profiles.find(client,session.projectId,session.agentId,'read');
    const secrets=await this.profiles.namedSecrets(client,profile.id);
    const guarded=Object.keys(secrets.current).length>0 || secrets.retired.length>0;
    // Runs take turns with the people of the project and wait for as long as it takes: they hold no AI place.
    const filter=(signal:AbortSignal)=>this.profiles.secretFilter(secrets,'runs/'+session.projectId,{signal,waitMs:null});
    const description=documentToText(presentText(issue.stored,issue.key).document);
    const source={issue:{key:issue.key,title:issue.title,status:issue.status.name,description},messages};
    const action=profile.contextAction;
    return {
      access:{target:{projectId:session.projectId,issueId:session.issueId}},
      context:null,
      // Saved instructions hold no secret values; checkPayload refuses the request if they do.
      instructions:'Return a plain text answer for the requester. '+
        'Use these public agent instructions for the task: '+profile.instructions,
      // Secret checks run here, after the admission transaction.
      extendContext: async (signal:AbortSignal) => {
        const body=action && await this.readAction(action,secrets.current[action.bearerSecret],signal);
        const context=await checked(filter(signal).modelData({...source,...(action && {action:actionFields(action.fields,body)})}));
        await this.authorize(actor,input,this.db.pool);
        return context;
      },
      ...(guarded && {
        checkQueue:session.projectId,
        checkPayload:async (parts:readonly string[],signal:AbortSignal) => {
          if ((await checked(filter(signal).containsEach(parts))).some(found=>found!==false)) throw aiBadResult();
        },
        checkAnswer:async (text:string,signal:AbortSignal) => {
          if (malformed(text) || await checked(filter(signal).contains(text))) throw aiBadResult();
        },
      }),
      start:async ()=>{
        await client.query(`UPDATE ai_agent_sessions SET state='running',updated_at=clock_timestamp()
          WHERE id=$1 AND state='queued'`,[session.id]);
      },
      output:async (text:string)=>{
        if (malformed(text)) throw aiBadResult();
        return aiTextResult('agent',text);
      },
    };
  }

  private async readAction(action:AgentContextAction, value:string|undefined, signal:AbortSignal) {
    if (!value) throw new AiActionFailure(false);
    const retryable=(status:number)=>status===408 || status===429 || status>=500;
    const response=await this.outbound.request(action.url,{
      headers:{authorization:'Bearer '+value,accept:'application/json, application/x-ndjson'},
      captureBytes:actionBodyLimit+1,signal:AbortSignal.any([signal,AbortSignal.timeout(contextActionMs)]),
    }).catch(error=>{
      if (!(error instanceof ApiError)) throw error;
      throw new AiActionFailure(retryable(error.getStatus()));
    });
    if (response.status<200 || response.status>=300) throw new AiActionFailure(retryable(response.status));
    if (response.body.length>actionBodyLimit) throw new AiActionFailure(false);
    return actionBody(response.body.toString('utf8'));
  }

  private async finish(jobId:string,succeeded:boolean,jobError?:NonNullable<AiJob['error']>) {
    await this.db.transaction(async tx=>{
      const {client}=tx;
      await this.access.lockPermissionChanges(client,'shared');
      const row=await this.sessions.runtimeCandidate(client,undefined,jobId,true);
      if (!row) {
        const {rows:[stale]}=await client.query<{id:string}>(`UPDATE ai_agent_sessions
          SET state='failed',error='AI_CONTEXT_CHANGED',version=version+1,updated_at=clock_timestamp()
          WHERE job_id=$1 AND state IN ('queued','running') RETURNING id`,[jobId]);
        if (stale) await this.sessions.wakeAutomation(client,stale.id);
        return;
      }
      if (!['queued','running'].includes(row.state)) return;
      let answer:string|undefined;
      let author:Actor|undefined;
      let requester:Actor|undefined;
      let error=jobError??(succeeded?'AI_CONTEXT_CHANGED':'AI_INTERNAL_ERROR');
      if (succeeded && this.settings.allows(await this.settings.config(client,true),'agent')) {
        try {
          await this.access.lockProjectArchive(client,row.projectId);
          await this.profiles.find(client,row.projectId,row.agentId,'read');
          const current=await this.sessions.runtimeCandidate(client,row.id,undefined);
          if (!current) throw aiContextChanged();
          const {owner,executor}=await this.sessions.runtimeActors(client,current,true);
          if (current.ownerCredential) await requireAgentCredential(client,owner,row.projectId);
          const result=await this.jobs.ownedJob(owner,jobId,'agent',client);
          if (result.job.output?.feature==='agent') {
            // The profile lock and version check above fence changes to the secrets used at dispatch.
            answer=result.job.output.text;
            author=executor;
            requester=owner;
          } else if (result.job.error) error=result.job.error;
        } catch (cause) {
          if (!(cause instanceof ApiError) || cause.getStatus()>=500) throw cause;
          error=cause.getStatus()===400?'AI_INVALID_RESULT':'AI_CONTEXT_CHANGED';
        }
      }
      if (answer && author && requester && (row.invocation==='assignment' || row.invocation==='mention')) {
        const scope={projectId:row.projectId,issueId:row.issueId};
        const issue=await this.reader.find(author,{id:row.issueId},client,true);
        const current=await this.sessions.runtimeCandidate(client,row.id,undefined);
        if (!current || (current.invocation==='assignment' && current.assigneeId!==current.accountId) || issue.projectId!==row.projectId) answer=undefined;
        else if (await this.access.can(author,'issue.comment',scope,client,'write') &&
          await this.access.can(requester,'issue.comment',scope,client,'write')) {
          const body:RichDocument={type:'doc',version:documentVersion,content:[{type:'paragraph',content:[{type:'text',text:answer}]}]};
          await this.activity.addCommentToIssue(tx,author,scope,body,{type:'public'});
        }
      }
      await this.sessions.finishBuiltIn(client,row,answer,answer || row.deletedAgent?null:error);
    });
  }
}
