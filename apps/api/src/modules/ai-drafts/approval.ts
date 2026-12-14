import {Inject,Injectable} from '@nestjs/common';
import {plainTextDocument,type Actor,type AiApplyBacklog,type AiOutput,type AutomationInput,type IssueOptions} from '@taskcup/shared';
import {AccessService,ApiError,Database,type Transaction} from '../../core';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {requireLiveMutationToken} from '../../core/token-admission';
import {AiJobs,aiNotFound} from '../ai';
import {AutomationRules} from '../automation';
import {IssueReader,Issues} from '../issues';
import {accountSessionProof} from '../sessions';

type Feature='automationDraft'|'backlogDraft';
type Output<F extends Feature>=Extract<AiOutput,{feature:F}>;
const conflict=()=>new ApiError(409,'CONFLICT','The draft was already applied or is unavailable');
const invalidSelection=()=>new ApiError(400,'INVALID_INPUT','Select valid items and their parent epics');

function selectedItems(items:Output<'backlogDraft'>['items'],{indexes,edits=[]}:AiApplyBacklog) {
  const selected=new Set(indexes);
  const changes=new Map(edits.map(({index,...fields})=>[index,fields]));
  if (edits.some(({index})=>!selected.has(index))) throw invalidSelection();
  return indexes.map(index=>{
    const item=items[index];
    if (!item || (item.epicIndex!==undefined && !selected.has(item.epicIndex))) throw invalidSelection();
    return {index,...item,...changes.get(index)};
  });
}

function backlogTypes(types:IssueOptions['types']) {
  const standard=types.filter(type=>type.hierarchyLevel===0);
  const byName=standard.find(({name})=>/^(история|story)$/iu.test(name));
  return {epic:types.find(type=>type.epic && type.hierarchyLevel===1)?.id,
    story:(byName??standard.find(type=>type.isDefault)??standard[0])?.id};
}

@Injectable()
export class DraftApproval {
  constructor(@Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(AiJobs) private readonly jobs:AiJobs,
    @Inject(AutomationRules) private readonly rules:AutomationRules,
    @Inject(Issues) private readonly issues:Issues,
    @Inject(IssueReader) private readonly reader:IssueReader,
  ) {}

  automation(actor:Actor,projectId:string,id:string,rule:AutomationInput) {
    return this.approve(actor,projectId,id,'automationDraft',async ()=>{
      return this.rules.save(actor,projectId,{...rule,enabled:false,scope:{kind:'projects',projectIds:[projectId]}});
    });
  }

  backlog(actor:Actor,projectId:string,id:string,input:AiApplyBacklog) {
    return this.approve(actor,projectId,id,'backlogDraft',async (tx,draft)=>{
      const selection=selectedItems(draft.items,input);
      const types=backlogTypes((await this.reader.options(projectId,actor.language,tx.client)).types);
      if (selection.some(item=>!types[item.kind]))
        throw new ApiError(409,'AI_BACKLOG_TYPES','The project needs an epic and a standard story type');
      const created=new Map<number,Awaited<ReturnType<Issues['createInTransaction']>>>();
      for (const item of selection.sort((a,b)=>Number(b.kind==='epic')-Number(a.kind==='epic'))) {
        const parentId=item.epicIndex===undefined?undefined:created.get(item.epicIndex)?.id;
        if (item.epicIndex!==undefined && !parentId) throw invalidSelection();
        const issue=await this.issues.createInTransaction(tx,actor,projectId,{
          title:item.title,description:plainTextDocument(item.description),typeId:types[item.kind],
          ...(parentId && {parentId}),
        },undefined,{publishCreated:false,suppressMentions:true});
        created.set(item.index,issue);
      }
      tx.publish({type:'issue-ops.bulk.created',payload:{
        projectId,actorId:actor.id,issueIds:[...created.values()].map(item=>item.id),
      }});
      return {items:input.indexes.map(index=>created.get(index)!.result)};
    });
  }

  private approve<F extends Feature,T>(actor:Actor,projectId:string,id:string,feature:F,
    write:(tx:Transaction,output:Output<F>)=>Promise<T>) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      if (feature==='backlogDraft') {
        await lockIssueConfiguration(client);
        await lockProjectIssueConfiguration(client,projectId);
      }
      await this.access.lockPermissionChanges(client,'shared');
      await this.access.requireProject(actor,feature==='automationDraft'?'automation.manage':'ai-drafts.apply',projectId,client,undefined,'write');
      if (feature==='backlogDraft') await this.access.requireProject(actor,'issue.create',projectId,client,undefined,'write');
      if (!await this.access.can(actor,'ai.use',{},client,'write')) throw new ApiError(403,'FORBIDDEN','Permission denied');
      if (actor.token) await requireLiveMutationToken(client,actor,projectId);
      else if (!await accountSessionProof(client,actor)) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      const {input,job}=await this.jobs.ownedJob(actor,id,feature,client,true);
      if (input && (!('projectId' in input) || input.projectId?.toLowerCase()!==projectId)) throw aiNotFound();
      if (job.error==='AI_CONTEXT_CHANGED') throw aiNotFound();
      if (job.output?.feature!==feature) throw conflict();
      const {rowCount}=await client.query(
        'INSERT INTO ai_draft_confirmations(job_id) VALUES($1) ON CONFLICT DO NOTHING',[id],
      );
      if (!rowCount) throw conflict();
      return write(tx,job.output as Output<F>);
    });
  }
}
