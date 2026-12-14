import {Inject,Injectable} from '@nestjs/common';
import {aiOutputSchema,type Actor,type AiGenerationFeature,type AiJobInput,type AiOutput,type AiSearchItem} from '@taskcup/shared';
import {AccessService,ApiError,visibleIssues} from '../../core';
import {IssueActivity} from '../issues';
import {ReleaseDetails} from '../releases';
import {aiDisabled,type AiConnection,type AiProviderSettings} from './settings';

type Input<F extends AiGenerationFeature> = Extract<AiJobInput,{feature:F}>;
export type AiContextAccess = {
  snapshot?:string;
  target: {projectId:string;issueId?:string}|null;
  issueIds?:string[];
  commentIds?:string[];
  projectIds?:string[];
  sourceRefs?:Pick<AiSearchItem,'id'|'source'>[];
};
export type AiTask = {
  access:AiContextAccess;
  instructions:string;
  context:unknown;
  start?():Promise<void>;
  // Tasks with the same queue wait for one another: they wait outside the AI places, a limited number at a time.
  checkQueue?:string;
  extendContext?(signal:AbortSignal):Promise<unknown>;
  checkPayload?(parts:readonly string[],signal:AbortSignal):Promise<void>;
  // The answer is saved before this check: repeating it does not repeat the provider request.
  checkAnswer?(text:string,signal:AbortSignal):Promise<void>;
} & ({
  output(text:string,actor:Actor):Promise<AiOutput>;
  run?:never;
} | {
  output?:never;
  run(embed:(input:string[])=>Promise<number[][]>,signal:AbortSignal,settings:AiProviderSettings):Promise<AiOutput>;
});
type TaskHandler<F extends AiGenerationFeature> = (actor:Actor,input:Input<F>,client:AiConnection)=>Promise<AiTask>;
type ContextVerifier<F extends AiGenerationFeature> =
  (actor:Actor,input:Input<F>,context:AiContextAccess,client:AiConnection)=>Promise<void>;
type AdmissionCheck<F extends AiGenerationFeature> =
  (actor:Actor,input:Input<F>,client:AiConnection)=>Promise<unknown>;
type DeferredActor<F extends AiGenerationFeature> =
  (ownerId:string,jobId:string,input:Input<F>,client:AiConnection)=>Promise<Actor|null>;

export class AiActionFailure extends Error {
  readonly retryAfter = 0;
  constructor(readonly retryable: boolean) { super('AI task action failed'); }
}

// A resource of Taskcup itself is busy: the job is queued again.
export class AiTaskBusy extends Error {
  readonly retryable = true;
  readonly retryAfter = 0;
  constructor() { super('AI task is busy'); }
}

// The task has not started yet: the job waits in the queue and keeps its attempts.
export class AiTaskWaiting extends Error {
  constructor() { super('AI task is waiting for its turn'); }
}

export const aiNotFound=()=>new ApiError(404,'NOT_FOUND','Resource not found');
export const aiBadResult=()=>new ApiError(400,'AI_INVALID_RESULT','The provider returned an invalid result');
export const aiContextChanged=()=>new ApiError(404,'AI_CONTEXT_CHANGED','AI context is unavailable');

export function aiTextResult(feature:'description'|'summary'|'definition'|'releaseNotes'|'agent',text:string) {
  const parsed=aiOutputSchema.safeParse({feature,text});
  if (!parsed.success) throw aiBadResult();
  return Promise.resolve(parsed.data);
}

@Injectable()
export class AiTasks {
  private readonly handlers=new Map<AiGenerationFeature,TaskHandler<AiGenerationFeature>>();
  private readonly verifiers=new Map<AiGenerationFeature,ContextVerifier<AiGenerationFeature>>();
  private readonly admissionChecks=new Map<AiGenerationFeature,AdmissionCheck<AiGenerationFeature>>();
  private readonly deferredActors=new Map<AiGenerationFeature,DeferredActor<AiGenerationFeature>>();

  constructor(
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(ReleaseDetails) private readonly releases:ReleaseDetails,
  ) {}

  register<F extends AiGenerationFeature>(feature:F,handler:TaskHandler<F>,verify?:ContextVerifier<F>,admission?:AdmissionCheck<F>) {
    if (this.handlers.has(feature)) throw Error('Duplicate AI feature: '+feature);
    this.handlers.set(feature,(actor,input,client)=>handler(actor,input as Input<F>,client));
    if (verify) this.verifiers.set(feature,(actor,input,context,client)=>verify(actor,input as Input<F>,context,client));
    if (admission) this.admissionChecks.set(feature,(actor,input,client)=>admission(actor,input as Input<F>,client));
  }

  async checkAdmission(actor:Actor,input:AiJobInput,client:AiConnection) {
    const check=this.admissionChecks.get(input.feature);
    if (check) await check(actor,input,client);
    else await this.prepare(actor,input,client);
  }

  registerDeferredActor<F extends AiGenerationFeature>(feature:F,resolve:DeferredActor<F>) {
    if (this.deferredActors.has(feature)) throw Error('Duplicate deferred AI actor: '+feature);
    this.deferredActors.set(feature,(ownerId,jobId,input,client)=>resolve(ownerId,jobId,input as Input<F>,client));
  }

  deferredActor(ownerId:string,jobId:string,input:AiJobInput,client:AiConnection) {
    return this.deferredActors.get(input.feature)?.(ownerId,jobId,input,client);
  }

  async prepare(actor:Actor,input:AiJobInput,client:AiConnection):Promise<AiTask> {
    const handler=this.handlers.get(input.feature);
    if (handler) return handler(actor,input,client);
    throw aiDisabled();
  }

  async verify(actor:Actor,input:AiJobInput,context:AiContextAccess,client:AiConnection) {
    const {target,issueIds:extraIssues=[],commentIds=[]}=context;
    const issueIds=new Set(extraIssues);
    if (target?.issueId) issueIds.add(target.issueId);
    const projectsByIssue=new Map<string,string>();
    if (issueIds.size) {
      const scope=visibleIssues(this.access,actor,true);
      const {rows}=await client.query<{id:string;project_id:string}>(`
        SELECT i.id,i.project_id FROM (${scope.sql}) i
        WHERE i.id=ANY($${scope.values.length+1}::uuid[]) AND i.deleted_at IS NULL`,[...scope.values,[...issueIds]]);
      if (rows.length!==issueIds.size) throw aiContextChanged();
      for (const row of rows) projectsByIssue.set(row.id,row.project_id);
    }
    if (target) {
      const {issueId}=target;
      const project=issueId ? projectsByIssue.get(issueId)! : target.projectId;
      if (!await this.access.can(actor,'project.view',{projectId:project},client,'read')) throw aiContextChanged();
      if (input.feature==='description')
        await this.access.requireProject(actor,'issue.edit',project,client,issueId,'write');
      if (input.feature==='breakdown' || (input.feature==='similar' && 'draft' in input))
        await this.access.requireProject(actor,'issue.create',project,client,undefined,'write');
      if (issueId && commentIds.length && !await this.activity.canReadCommentDocuments(actor,issueId,commentIds,client))
        throw aiContextChanged();
    }
    if (input.feature==='releaseNotes') await this.releases.notesVersion(actor,input.projectId,input.versionId,client);
    if (input.feature==='tql' && !await this.access.can(actor,'query.search',{},client,'read')) throw aiContextChanged();
    await this.verifiers.get(input.feature)?.(actor,input,context,client);
  }
}
