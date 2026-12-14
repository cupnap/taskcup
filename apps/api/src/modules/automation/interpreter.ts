import {admittedAccount} from '../../core/selectable-people';
import {isDeepStrictEqual} from 'node:util';
import {Inject,Injectable,Optional} from '@nestjs/common';
import {idSchema,type Actor,type AutomationCondition,type AutomationRule,type AutomationStep,type AutomationRun,type CommentVisibility,type Issue} from '@taskcup/shared';
import {AccessService,ApiError,Database,intersectReadScopes,type Transaction,visibleIssues} from '../../core';
import {enqueuePluginAction} from '../../core/plugin-runtime';
import {resolvePluginProcesses} from '../../core/plugin-process';
import {IssueActivity,IssueReader,Issues,IssueTransitions,issueMentionNames,presentIssueMentions,presentText} from '../issues';
import {QueryService} from '../query';
import {EntityProperties} from '../issue-extras';
import {asText,expressionError,issueValues,limitError,smartFields,smartRoot,smartValue,type SmartScope,type SmartValueScope} from './smart';
import {compareCondition} from './conditions';
import {commentStepContext} from './comment-policy';
import {registeredAction} from './registry';
import {domainAudit,hasAutomationAttachments} from './domain';
import {isAutomationOutgoing,type OutgoingName} from './outgoing-config';

export type RuleEvent = {id?:string;issueId:string|null;projectId:string|null;initiatorId:string|null;context:Record<string,unknown>};
type Item = Omit<Issue,'actions'>;
type Frame = {issue:Item|null;projectId:string|null};
type Cursor={issueId:string|null;projectId:string|null;parent?:number;lane:'then'|'else';next:number;bindings?:SmartScope};
export type RuleCheckpoint={frames:Cursor[];variables:SmartScope;createdId:string|null;lookupIds:string[];
  sourceIssueIds:string[];agent?:AgentStep;deletedIssueIds?:string[];triggerValues?:unknown;external?:true;externalData?:true;delayedSeconds:number;now:string};
type AgentStep = {sessionId:string;issueId:string};
type Pause={seconds:number}|{external:true}|{agent:true};
type OutgoingStep={name:OutgoingName;stepIndex:number;config:Record<string,string>;actor:Actor;owner:Actor;issue:Item|null;
  projectId:string|null;sourceIssueIds:string[]};
type Continuation={checkpoint?:RuleCheckpoint;response?:SmartScope;agentAnswer?:string;admit?:()=>Promise<void>;prepare:(step:OutgoingStep)=>Promise<void>};
export type ExecutionProgress={trace:AutomationRun['trace'];acted:boolean};
export type TraceEntry=AutomationRun['trace'][number] & {messageIssueIds?:string[]};
type Execution = {tx:Transaction;rule:AutomationRule;actor:Actor;owner:Actor;trigger:Item|null;event:RuleEvent;max:number;
  trace:TraceEntry[];eventValues:SmartScope;acted:boolean;state:RuleCheckpoint;readIds:Set<string>;deletedIds:Set<string>;continuation?:Continuation};
const missing=()=>new ApiError(404,'NOT_FOUND','Work item not found');
const scopeProjects=(r:AutomationRule)=>r.scope.kind==='projects'?r.scope.projectIds:null;
const inScope=(r:AutomationRule,p:string)=>r.scope.kind==='global' || r.scope.projectIds.includes(p);
const safeAgentResponseActions = new Set(['comment','edit','condition','if']);
const noTarget=()=>new ApiError(400,'AUTOMATION_TARGET','A work item is required for this step');

// A registered presenter can conditionally expose individual keys within an object.
function commonFields(left: Record<string,unknown>, right: Record<string,unknown>): Record<string,unknown> {
  const common: Record<string,unknown> = Object.create(null) as Record<string,unknown>;
  for (const [key,value] of Object.entries(left)) {
    if (!Object.hasOwn(right,key)) continue;
    const theirs=right[key];
    if (isDeepStrictEqual(value,theirs)) common[key]=value;
    else if (value && theirs && typeof value==='object' && typeof theirs==='object' &&
      !Array.isArray(value) && !Array.isArray(theirs))
      common[key]=commonFields(value as Record<string,unknown>,theirs as Record<string,unknown>);
  }
  return common;
}

@Injectable()
export class RuleInterpreter {
  constructor(@Inject(AccessService) private readonly access:AccessService,@Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(Issues) private readonly issues:Issues,@Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(IssueTransitions) private readonly transitions:IssueTransitions,@Inject(QueryService) private readonly query:QueryService,
    @Inject(Database) private readonly db?:Database,
    @Optional() @Inject(EntityProperties) private readonly properties?:EntityProperties) {}

  private async readItem(tx:Transaction,actor:Actor,owner:Actor,id:string,deleted=false,archived=false):Promise<Item> {
    const read = async (person: Actor) => {
      if (!deleted) return this.reader.detail(person,{id},tx.client,archived);
      const {stored,...row} = await this.reader.find(person,{id},tx.client,false,true);
      const {document} = presentText(stored,row.key);
      const text = {issueId:row.id,projectId:row.projectId,document};
      const names = await issueMentionNames(tx.client,this.access,person,[text]);
      return {...row,descriptionDocument:document,...presentIssueMentions(text,names)};
    };
    const item=await read(actor);
    if (actor.id===owner.id) return item;
    const other=await read(owner);
    const extensions = commonFields(item.extensions ?? {}, other.extensions ?? {});
    const mentions = item.mentions?.filter(person => other.mentions?.some(otherPerson =>
      person.id === otherPerson.id && person.name === otherPerson.name));
    return {...item,parentId:item.parentId===other.parentId?item.parentId:null,extensions,mentions};
  }

  private async values(run:Execution,item:Item|null) {
    if (!item) return null;
    const base=await issueValues(run.tx,item);
    const parentId=item.parentId;
    let parent=null;
    if (parentId && await this.reader.canRead(run.actor,parentId,item.projectId,false,run.tx.client) &&
        (run.owner.id===run.actor.id || await this.reader.canRead(run.owner,parentId,item.projectId,false,run.tx.client)))
      parent=await issueValues(run.tx,await this.readForRun(run,parentId));
    return {...base,parent};
  }

  private async readForRun(run:Execution,id:string) {
    const item=await this.readItem(run.tx,run.actor,run.owner,id,
      run.event.context.event==='issue.deleted' && id===run.event.issueId,run.event.context.archived===true && id===run.event.issueId);
    if (!inScope(run.rule,item.projectId)) throw missing();
    run.readIds.add(id);
    return item;
  }

  async execute(tx:Transaction,rule:AutomationRule,actor:Actor,event:RuleEvent,maxSteps:number,
    onFailure?:(progress:ExecutionProgress)=>void,continuation?:Continuation) {
    const {rows:[owner]}=await tx.client.query<Actor>(`SELECT id,sysadmin,localization_user_language(coalesce(language_preference,language),language_inherited) AS language,'' AS "sessionId" FROM users
      WHERE id=$1 AND ${admittedAccount('users')} FOR SHARE`,[rule.ownerId]);
    if (!owner) throw missing();
    const deletedIds=new Set(continuation?.checkpoint?.deletedIssueIds);
    const deleted=event.context.event==='issue.deleted';
    const issue=event.issueId && !deletedIds.has(event.issueId)
      ? await this.readItem(tx,actor,owner,event.issueId,deleted,event.context.archived===true) : null;
    const projectId=issue?.projectId ?? event.projectId;
    if (projectId && (!inScope(rule,projectId) || (event.projectId && projectId!==event.projectId))) throw missing();
    if (projectId && !event.issueId) {
      await this.access.requireProject(actor,'issue.view',projectId,tx.client);
      await this.access.requireProject(owner,'project.view',projectId,tx.client);
    }
    const {rows:[initiator]}=event.initiatorId ? await tx.client.query<{id:string;displayName:string}>(
      'SELECT id,name AS "displayName" FROM users WHERE id=$1',[event.initiatorId]) : {rows:[]};
    const state:RuleCheckpoint=continuation?.checkpoint??{
      frames:[{issueId:issue?.id??null,projectId,lane:'then',next:0}],variables:{},createdId:null,lookupIds:[],
      sourceIssueIds:[],delayedSeconds:0,now:new Date().toISOString(),
    };
    const readIds=new Set([...state.sourceIssueIds,...deletedIds]);
    if (issue) readIds.add(issue.id);
    const dependencies=state.sourceIssueIds.filter(id=>id!==event.issueId && !deletedIds.has(id));
    if (dependencies.length) await this.checkDependencies(tx,actor,owner,dependencies,rule);
    if (deletedIds.size) await this.checkDependencies(tx,actor,owner,[...deletedIds],rule,true);
    Object.assign(state.variables,continuation?.response);
    const run:Execution={tx,rule,actor,owner,trigger:issue,event,trace:[],readIds,deletedIds,state,continuation,acted:false,max:maxSteps,
      eventValues:{comment:event.context.comment,approval:event.context.approval,form:event.context.form,forms:event.context.forms,initiator:initiator??null,inputs:event.context.inputs??{},changelog:event.context.changelog??{},
        webhookData:event.context.webhookData,worklog:event.context.worklog,sprint:event.context.sprint,
        version:event.context.version,project:event.context.project}};
    try {
      const pause=await this.walk(run);
      if (pause) {
        if (run.trigger && state.triggerValues===undefined && rule.steps.some(step=>JSON.stringify(step).includes('triggerIssue')))
          state.triggerValues=await this.values(run,run.trigger);
        state.sourceIssueIds=[...run.readIds].filter(id=>!deletedIds.has(id));
        if (deletedIds.size) state.deletedIssueIds=[...deletedIds];
        if (Buffer.byteLength(JSON.stringify(state))>262144) throw limitError();
        return {steps:run.trace.length,trace:run.trace,matched:run.acted,pause,checkpoint:state};
      }
    } catch(error) {
      onFailure?.({acted:run.acted,trace:run.trace});
      throw error;
    }
    return {steps:run.trace.length,trace:run.trace,matched:run.acted};
  }

  private async checkDependencies(tx:Transaction,actor:Actor,owner:Actor,ids:readonly string[],rule:AutomationRule,includeInactive=false) {
    const left=visibleIssues(this.access,actor,includeInactive);
    const visible=actor.id===owner.id?left:intersectReadScopes(left,visibleIssues(this.access,owner,includeInactive));
    const values:unknown[]=[...visible.values];
    const idParam='$'+values.push(ids);
    const projects=scopeProjects(rule);
    const scope=projects?' AND project_id=ANY($'+values.push(projects)+'::uuid[])':'';
    const {rowCount}=await tx.client.query(`SELECT id FROM (${visible.sql}) v WHERE id=ANY(${idParam}::uuid[])${scope}`,values);
    if (rowCount!==ids.length) throw missing();
  }

  private async walk(run:Execution):Promise<Pause|undefined> {
    const {state}=run;
    while (state.frames.length) {
      const cursor=state.frames.at(-1)!;
      // An earlier branch can cascade-delete a target whose branch has not started.
      if (cursor.issueId && !cursor.projectId && run.deletedIds.has(cursor.issueId)) {
        state.frames.pop();
        continue;
      }
      const index=run.rule.steps.findIndex((step,i)=>i>=cursor.next && step.parent===cursor.parent && (step.lane??'then')===cursor.lane);
      if (index===-1) {
        state.frames.pop();
        continue;
      }
      cursor.next=index+1;
      const step=run.rule.steps[index]!;
      if (run.trace.length>=run.max) throw limitError();
      const entry:TraceEntry={step:index,issueId:cursor.issueId,kind:step.kind,outcome:'failed'};
      run.trace.push(entry);
      const read=(id:string)=>this.readForRun(run,id);
      const issue=cursor.issueId && !run.deletedIds.has(cursor.issueId)?await read(cursor.issueId):null;
      if (!issue) cursor.issueId=null;
      const frame:Frame={issue,projectId:issue?.projectId??cursor.projectId};
      cursor.projectId=frame.projectId;
      const current=await this.values(run,frame.issue);
      const itemValues:SmartScope={...state.variables,...cursor.bindings,issue:current,now:state.now};
      const source=JSON.stringify(step);
      if (state.agent && source.includes('agentResponse')) {
        if (frame.issue?.id!==state.agent.issueId || !safeAgentResponseActions.has(step.kind))
          throw new ApiError(403,'AUTOMATION_TARGET','The agent response can be used only on its original work item');
        itemValues.agentResponse = run.continuation?.agentAnswer;
      }
      if (source.includes('triggerIssue') && run.event.issueId) {
        if (run.trigger && !run.deletedIds.has(run.trigger.id) && frame.issue?.id!==run.trigger.id) await read(run.trigger.id);
        if (run.trigger) state.triggerValues??=await this.values(run,run.trigger);
        itemValues.triggerIssue=state.triggerValues;
      }
      if (source.includes('createdIssue') && state.createdId && !run.deletedIds.has(state.createdId))
        itemValues.createdIssue=await this.values(run,await read(state.createdId));
      if (source.includes('lookupIssues') && step.kind!=='lookupIssues') {
        const found=[];
        for (const id of state.lookupIds) if (!run.deletedIds.has(id)) found.push(await this.values(run,await read(id)));
        itemValues.lookupIssues=found;
      }
      const {scope,visibility}=commentStepContext(step,run.event.issueId,frame.issue?.id??null,
        (run.event.context.commentAudiences as CommentVisibility[]|undefined)??[],run.eventValues,itemValues);
      if (step.kind==='condition' || step.kind==='if') {
        const pass=await this.condition(run,frame,step.condition,scope);
        entry.outcome='completed';
        if (step.kind==='if') state.frames.push({...cursor,parent:index,lane:pass?'then':'else',next:index+1});
        else if (!pass) state.frames.pop();
      } else if (step.kind==='lookupIssues') {
        state.lookupIds=await this.query.matchingIssues(run.tx.client,run.actor,step.query,scopeProjects(run.rule),null,100,run.owner,true);
        entry.outcome='completed';
      } else if (step.kind==='branch') {
        const ids=await this.related(run,frame,step.relation,step.query);
        if (ids.length>100) throw limitError();
        entry.outcome='completed';
        for (const id of ids.reverse()) state.frames.push({...cursor,issueId:id,projectId:null,parent:index,lane:'then',next:index+1});
      } else if (step.kind==='forEach') {
        const items=await smartValue(run.tx,step.expression,scope);
        if (!Array.isArray(items)) throw expressionError();
        if (items.length>100) throw limitError();
        entry.outcome='completed';
        for (const item of [...items].reverse()) state.frames.push({...cursor,parent:index,lane:'then',next:index+1,
          bindings:{...cursor.bindings,[step.variable]:item}});
      } else {
        if (!run.acted) await run.continuation?.admit?.();
        const created=state.createdId;
        const pause=await this.act(run,frame,index,step,scope,entry,visibility);
        if(step.kind==='create' || state.createdId!==created)entry.issueId=state.createdId;
        if(issue && !frame.issue) cursor.issueId=null;
        entry.outcome='completed';
        run.acted=true;
        if (pause) return pause;
      }
    }
  }

  private async condition(run:Execution,{issue,projectId}:Frame,c:AutomationCondition,scope:SmartValueScope) {
    const {tx,actor}=run;
    if (c.kind==='user') {
      const id=c.subject==='initiator' ? (smartRoot(scope,'initiator') as {id:string}|null)?.id
        : ({actor:actor.id,assignee:issue?.assigneeId,reporter:issue?.authorId})[c.subject];
      if (!id) return false;
      const {rows:[row]}=await tx.client.query<{matches:boolean}>(
        'SELECT $3=ANY(permission_subjects($1,$2,false)) AS matches',[id,projectId,c.principal]);
      return !!row?.matches;
    }
    if (c.kind==='tql') return !!issue && !!(await this.query.matchingIssues(tx.client,actor,c.query,scopeProjects(run.rule),issue.id,1,run.owner)).length;
    if (c.kind==='attachments') {
      if(c.resource==='forms')throw new ApiError(400,'AUTOMATION_ACTION','Forms are unavailable');
      return !!issue && (await hasAutomationAttachments(tx,issue.id))===c.present;
    }
    if (c.kind==='related') {
      if (!issue) return false;
      const ids=await this.related(run,{issue,projectId},c.relation);
      for(const id of ids) run.readIds.add(id);
      if (!ids.length) return c.operator==='none';
      if (c.operator==='some') return true;
      if (!c.query) return c.operator==='all';
      if (ids.length>100) throw limitError();
      const some=c.operator==='matchesSome' || c.operator==='none';
      const matches=await this.query.matchingIssues(tx.client,actor,c.query,scopeProjects(run.rule),null,some?1:ids.length,run.owner,false,ids);
      if (c.operator==='none') return matches.length===0;
      return some?matches.length>0:matches.length===ids.length;
    }
    return compareCondition(tx,c,scope);
  }

  private visible(run:Execution) {
    const actor=visibleIssues(this.access,run.actor);
    return run.actor.id===run.owner.id?actor:intersectReadScopes(actor,visibleIssues(this.access,run.owner));
  }

  private async related(run:Execution,{issue}:Frame,kind:Extract<AutomationStep,{kind:'branch'}>['relation'],query?:string):Promise<string[]> {
    if (kind==='created') return run.state.createdId && !run.deletedIds.has(run.state.createdId)?[run.state.createdId]:[];
    const projects=scopeProjects(run.rule);
    if (kind==='tql') return this.query.matchingIssues(run.tx.client,run.actor,query!,projects,null,101,run.owner);
    if (!issue) return [];
    const visible=this.visible(run);
    const values:unknown[]=[...visible.values];
    const id='$'+values.push(issue.id);
    let relation:string;
    switch(kind) {
      case 'subtasks': relation=`i.parent_id=${id} AND t.subtask`; break;
      case 'stories': relation=`i.parent_id=${id} AND NOT t.subtask AND ${issue.type.epic?'TRUE':'FALSE'}`; break;
      case 'parent': case 'epic':
        relation=`i.id=(SELECT parent_id FROM visible WHERE id=${id})${kind==='epic'?' AND t.epic':''}`;
        break;
      case 'linked':
        relation=`i.id IN (SELECT target_id FROM issue_links WHERE source_id=${id}
          UNION ALL SELECT source_id FROM issue_links WHERE target_id=${id})`;
    }
    const scope=projects?'AND i.project_id=ANY($'+values.push(projects)+'::uuid[])':'';
    const {rows}=await run.tx.client.query<{id:string}>(`WITH visible AS NOT MATERIALIZED (${visible.sql})
      SELECT i.id FROM visible i JOIN issue_types t ON t.id=i.type_id WHERE ${relation} ${scope} ORDER BY i.id LIMIT 101`,values);
    return rows.map(r=>r.id);
  }

  private async assignee(run:Execution,issue:Item,index:number,step:Extract<AutomationStep,{kind:'assign'}>) {
    const client=run.tx.client;
    const assignable=await this.access.can(step.users,'issue.assignable',{projectId:issue.projectId},client);
    const candidates=step.users.filter(id=>assignable.has(id));
    if (!candidates.length || (step.mode==='fixed' && !assignable.has(step.users[0]!))) throw missing();
    if (step.mode==='fixed') return step.users[0]!;
    if (step.mode==='balanced') {
      const visible=this.visible(run);
      const values:unknown[]=[...visible.values,issue.projectId,candidates];
      const {rows:[row]}=await client.query<{id:string}>(`WITH visible AS NOT MATERIALIZED (${visible.sql}), counts AS
        (SELECT i.assignee_id,count(*) AS load FROM visible i JOIN issue_statuses s ON s.id=i.status_id AND s.category<>'done'
         WHERE i.project_id=$${values.length-1} AND i.assignee_id=ANY($${values.length}::uuid[]) GROUP BY i.assignee_id)
        SELECT u.id FROM unnest($${values.length}::uuid[]) WITH ORDINALITY u(id,ord) LEFT JOIN counts ON counts.assignee_id=u.id
        ORDER BY coalesce(counts.load,0),u.ord LIMIT 1`,values);
      return row!.id;
    }
    // Serialize the first rotation as well as subsequent assignments.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('automation.rotation:' || $1::uuid::text || ':' || $2::int::text,0))",
      [run.rule.id,index]);
    const {rows:[old]}=await client.query<{last_user:string}>('SELECT last_user FROM automation_rotation WHERE rule_id=$1 AND step=$2',[run.rule.id,index]);
    const next=candidates[((old?candidates.indexOf(old.last_user):-1)+1)%candidates.length]!;
    await client.query(`INSERT INTO automation_rotation(rule_id,step,last_user) VALUES($1,$2,$3)
      ON CONFLICT(rule_id,step) DO UPDATE SET last_user=excluded.last_user`,[run.rule.id,index,next]);
    return next;
  }

  private async property(run:Execution,frame:Frame,step:Extract<AutomationStep,{kind:'property'}>,value:unknown) {
    const properties=this.properties;
    if (!properties) throw new ApiError(400,'AUTOMATION_ACTION','Entity properties are unavailable');
    const input=step.value.trimStart();
    if (typeof value==='string' && /^[\[{]/.test(input) && !input.startsWith('{{')) {
      try {value=JSON.parse(value) as unknown;} catch {throw expressionError();}
    }
    const body=Buffer.from(JSON.stringify(value??null));
    const {actor}=run;
    const target=step.target??'issue';
    if(target==='issue'){
      if(!frame.issue)throw noTarget();
      await properties.issue(actor,frame.issue.key,true,(work,entity)=>properties.put(work,entity,actor,step.key,body));
      return;
    }
    if(target==='project'){
      const project=frame.projectId;
      if(!project)throw new ApiError(400,'AUTOMATION_TARGET','A project is required for this step');
      await properties.project(actor,project,true,async(work,entity)=>{
        await properties.put(work,entity,actor,step.key,body);
        await domainAudit(run,'issue-extras.project-properties.edit',project,entity.id,'automation/property');
      });
      return;
    }
    const id={actor:actor.id,assignee:frame.issue?.assigneeId,reporter:frame.issue?.authorId,initiator:run.event.initiatorId}[target];
    if(!id)throw new ApiError(400,'AUTOMATION_TARGET','The selected user is unavailable');
    await properties.user(actor,id,true,async(work,entity)=>{
      await properties.put(work,entity,actor,step.key,body);
      await domainAudit(run,id===actor.id?'issue-extras.user-properties.edit':'issue-extras.user-properties.manage',null,id,'automation/property');
    });
  }

  private async act(run:Execution,frame:Frame,index:number,
    step:Exclude<AutomationStep,{kind:'branch'|'forEach'|'if'|'condition'|'lookupIssues'}>,scope:SmartValueScope,
    entry:TraceEntry,visibility?:CommentVisibility):Promise<Pause|undefined> {
    const {tx,actor}=run;
    const issue=frame.issue;
    const render=(value:string)=>smartValue(tx,value,scope);
    if(step.kind==='variable') {
      run.state.variables[step.name]=await render(step.value);
      return;
    }
    if(step.kind==='lookupTable') {
      const entries=[];
      for(const [key,value] of Object.entries(step.entries)) entries.push([key,await render(value)]);
      run.state.variables[step.name]=Object.fromEntries(entries);
      return;
    }
    if(step.kind==='reFetch') {
      const id=run.event.issueId;
      if (id && !run.deletedIds.has(id)) {
        run.trigger=issue?.id===id?issue:await this.readForRun(run,id);
        delete run.state.triggerValues;
      }
      return;
    }
    if(step.kind==='property'){
      await this.property(run,frame,step,await render(step.value));
      return;
    }
    if(step.kind==='log') {
      // External input and provider responses can carry unknown credentials or personal data.
      const dynamic=step.message.includes('{{');
      const privateInput=run.event.context.event==='webhook' || !!run.event.context.comment ||
        Object.keys(run.eventValues.inputs as object).length>0 || run.state.externalData;
      if (!dynamic || !privateInput) {
        entry.message=Array.from(asText(await render(step.message))).slice(0,1000).join('').replaceAll('\0','');
        if (dynamic) entry.messageIssueIds=[...run.readIds];
      }
      return;
    }
    if(step.kind==='delay') {
      run.state.delayedSeconds+=step.seconds;
      if(run.state.delayedSeconds>604800)throw limitError();
      return {seconds:step.seconds};
    }
    if (step.kind==='pluginAction') {
      if (!issue) throw noTarget();
      const kind='automationActions' as const;
      const [target]=await resolvePluginProcesses(tx.client,[issue.projectId],[{ref:step,kind}]);
      const plugin=target && await this.access.pluginServiceActor(target.plugin.id,tx.client);
      if (!plugin || !await this.access.can(plugin,'issue.view',{projectId:issue.projectId,issueId:issue.id},tx.client,'read'))
        throw new ApiError(409,'AUTOMATION_ACTION','This app action is unavailable');
      const queued=await enqueuePluginAction(tx,{pluginKey:step.pluginKey,moduleKey:step.moduleKey,config:step.config,
        kind,projectId:issue.projectId,issueId:issue.id,actorId:actor.id});
      if (!queued) throw new ApiError(409,'AUTOMATION_ACTION','This app action is unavailable');
      return;
    }
    if (step.kind==='extension') {
      const config:Record<string,string>={};
      for (const [key,value] of Object.entries(step.config)) config[key]=asText(await render(value));
      if (isAutomationOutgoing(step.name)) {
        if (!run.continuation) throw new ApiError(400,'AUTOMATION_ACTION','Outgoing actions require a queued rule');
        if (run.trigger && run.state.triggerValues===undefined && run.rule.steps.some(next=>JSON.stringify(next).includes('triggerIssue')))
          run.state.triggerValues=await this.values(run,run.trigger);
        if (run.state.lookupIds.length) for(const id of run.state.lookupIds) run.readIds.add(id);
        const sourceIssueIds=[...run.readIds].filter(id=>!run.deletedIds.has(id));
        await run.continuation.prepare({...frame,stepIndex:index,actor,owner:run.owner,name:step.name,config,sourceIssueIds});
        run.state.external=true;
        run.state.externalData=true;
        return {external:true};
      }
      const action=registeredAction(step.name,step.config,this.db);
      const deferred = await action({tx,actor,owner:run.owner,rule:run.rule,runId:run.event.id,...frame,readIssue:id=>this.readForRun(run,id),
        created:async id=>{run.state.createdId=(await this.readForRun(run,id)).id;},deleted:ids=>{
          const relevant=new Set([...run.readIds,...run.state.lookupIds,...run.state.frames.map(cursor=>cursor.issueId),run.state.createdId]);
          for (const id of ids) if (relevant.has(id)) run.deletedIds.add(id);
          frame.issue=null;
        }},config);
      if (deferred) {
        if (!run.event.id || !frame.issue) throw noTarget();
        run.state.agent = {sessionId:deferred.sessionId,issueId:frame.issue.id};
        return {agent:true};
      }
      return;
    }
    if (step.kind==='create') {
      const fields=await smartFields(tx,step.fields,scope);
      const projectId=typeof fields.projectId==='string'?fields.projectId:frame.projectId;
      delete fields.projectId;
      if (!projectId || !idSchema.safeParse(projectId).success || !inScope(run.rule,projectId)) throw missing();
      await this.access.requireProject(run.owner,'project.view',projectId,tx.client);
      if (typeof fields.parentId==='string') await this.readForRun(run,fields.parentId);
      if (step.subtask) {
        if (!issue || projectId!==issue.projectId) throw noTarget();
        fields.parentId=issue.id;
        if (!fields.typeId) {
          const {rows:[type]}=await tx.client.query<{id:string}>(`SELECT id FROM issue_types WHERE project_id=$1 AND subtask
            AND available ORDER BY position,id LIMIT 1`,[projectId]);
          if (!type) throw new ApiError(422,'AUTOMATION_TARGET','Subtask type is unavailable');
          fields.typeId=type.id;
        }
      }
      const created=await this.issues.create(actor,projectId,fields,{includeHidden:true});
      const readable='id' in created && (actor.id===run.owner.id ||
        await this.reader.canRead(run.owner,created.id,projectId,false,tx.client));
      run.state.createdId=readable ? (await this.readForRun(run,created.id)).id : null;
      return;
    }
    if (!issue) throw noTarget();
    switch(step.kind) {
      case 'edit': {
        const patch=await smartFields(tx,step.fields,scope);
        if (typeof patch.parentId==='string') await this.readForRun(run,patch.parentId);
        if ('description' in patch && !('descriptionVersion' in patch)) patch.descriptionVersion=issue.descriptionVersion;
        frame.issue=await this.issues.update(actor,{id:issue.id},patch,{includeHidden:true});
        break;
      }
      case 'comment': {
        await this.activity.addComment(actor,{id:issue.id},{body:asText(await smartValue(tx,step.body,scope)),visibility},tx);
        break;
      }
      case 'transition':
        await this.transitions.transitionInternal(issue,step.statusId,actor);
        frame.issue=await this.reader.detail(actor,{id:issue.id},tx.client);
        break;
      case 'assign': {
        const assigneeId=await this.assignee(run,issue,index,step);
        frame.issue=await this.issues.update(actor,{id:issue.id},{assigneeId});
        break;
      }
    }
  }
}
