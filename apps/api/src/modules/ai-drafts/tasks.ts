import {Inject,Injectable} from '@nestjs/common';
import {
  aiBacklogItemSchema,aiOutputSchema,automationRuleInputSchema,
  type Actor,type AiJobInput,type AutomationInput,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,ApiError,Database} from '../../core';
import {AiTasks,aiBadResult,aiContextChanged,aiNotFound,type AiConnection,type AiContextAccess,type AiTask} from '../ai';
import {ruleQueries,validateAutomationTrigger} from '../automation';
import {Dashboards} from '../dashboard';
import {IssueReader,issueRuleFields} from '../issues';
import {QueryService} from '../query';
import {chartPoints,dashboardChart,insightFilters,insightScope,insightsOutput,insightsSnapshot,projectCharts,verifyInsightPeople} from './insights';

type Input<F extends AiJobInput['feature']>=Extract<AiJobInput,{feature:F}>;
const baselineGroups=['status','priority','type'] as const;
const modelRule=automationRuleInputSchema.pick({name:true,enabled:true,trigger:true,steps:true});
const backlogDraft=z.array(aiBacklogItemSchema).min(1).max(12).superRefine((items,ctx)=>{
  for (const [index,item] of items.entries()) {
    if (item.epicIndex===undefined) continue;
    if (item.kind!=='story' || items[item.epicIndex]?.kind!=='epic')
      ctx.addIssue({code:'custom',path:[index,'epicIndex'],message:'Choose a parent epic'});
  }
});

function parseGenerated<S extends z.ZodTypeAny>(text:string,schema:S):z.output<S> {
  let value:unknown;
  try {value=JSON.parse(text) as unknown;} catch {throw aiBadResult();}
  const result=schema.safeParse(value);
  if (!result.success) throw aiBadResult();
  return result.data as z.output<S>;
}

@Injectable()
export class DraftTasks {
  constructor(@Inject(AiTasks) tasks:AiTasks,
    @Inject(Database) private readonly db:Database,
    @Inject(Dashboards) private readonly dashboards:Dashboards,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly issues:IssueReader,
    @Inject(QueryService) private readonly queries:QueryService,
  ) {
    tasks.register('automationDraft',(actor,input,client)=>this.automation(actor,input,client),
      (actor,input,_context,client)=>this.project(actor,input.projectId,'automation.manage',client));
    tasks.register('backlogDraft',(actor,input,client)=>this.backlog(actor,input,client),
      (actor,input,_context,client)=>this.project(actor,input.projectId,'issue.create',client));
    tasks.register('projectInsights',(actor,input,client)=>this.insights(actor,input,client),
      async (actor,input,context,client)=>{
        await this.authorizeInsights(actor,input,client);
        const snapshot=insightsSnapshot.safeParse(JSON.parse(context.snapshot??'null'));
        if (!snapshot.success) throw aiContextChanged();
        await insightScope(this.access,actor,input.projectId,client,snapshot.data);
        if (snapshot.data.people) await verifyInsightPeople(actor,snapshot.data.people,client);
      },(actor,input,client)=>this.authorizeInsights(actor,input,client));
  }

  private async dashboard(actor:Actor,id:string,client:AiConnection) {
    try {
      const dashboard=await this.dashboards.find(actor,id,client);
      if (dashboard.ownerId!==actor.id || !await this.access.can(actor,'dashboard.manage',{},client,'write'))
        throw new ApiError(403,'FORBIDDEN','Permission denied');
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()===404) throw aiNotFound();
      throw error;
    }
  }

  private async project(actor:Actor,projectId:string,action:'automation.manage'|'issue.create'|'issue.view',client:AiConnection) {
    try {
      await this.access.requireProject(actor,'project.view',projectId,client,undefined,'read');
      await this.access.requireProject(actor,action,projectId,client,undefined,action==='issue.view'?'read':'write');
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()===404) throw aiNotFound();
      throw error;
    }
  }

  private async automation(actor:Actor,input:Input<'automationDraft'>,client:AiConnection):Promise<AiTask> {
    await this.project(actor,input.projectId,'automation.manage',client);
    const canReadOptions=await this.access.can(actor,'issue.view',{projectId:input.projectId},client,'read');
    const options=canReadOptions ? await this.issues.options(input.projectId,actor.language,client):null;
    const statuses=options?.statuses.map(({id,name})=>({id,name}))??[];
    const types=options?.types.map(({id,name})=>({id,name}))??[];
    const priorities=options?.priorities.map(({id,name})=>({id,name}))??[];
    return {
      access:{target:{projectId:input.projectId}},
      instructions:[
        'Return one automation rule draft as a JSON object with name, trigger and steps.',
        'Use triggers {kind:"events",events:[...]} with issue.created, issue.updated, issue.transitioned,',
        'issue.assigned, issue.commented or issue.field.changed (requires fields); {kind:"manual",inputs:[]}; or',
        '{kind:"scheduled",cron:"0 9 * * 1-5",tql:"..."}. Use only real Taskcup fields and supplied status and type IDs.',
        'Steps can be {kind:"comment",body}, {kind:"edit",fields}, {kind:"create",subtask,fields},',
        '{kind:"transition",statusId}, {kind:"lookupIssues",query}, or {kind:"condition",condition:{kind:"field",field,operator,value}}.',
        'Allowed field operators: equals, notEquals, contains, empty, greater, less.',
        'Do not invent identifiers, accounts, project scopes, or extension actions. Do not schedule actions unless requested.',
      ].join(' '),
      context:{request:input.prompt,fields:issueRuleFields().map(field=>field.key),types,statuses,priorities},
      output:async (text,viewer)=>{
        const generated=parseGenerated(text,modelRule);
        if (generated.trigger.kind==='extension' || generated.steps.some(step=>step.kind==='extension')) throw aiBadResult();
        try {
          validateAutomationTrigger(generated.trigger,input.projectId);
          for (const query of ruleQueries(generated)) await this.queries.validateGenerated(viewer,query);
        } catch (error) {
          if (error instanceof ApiError && error.getStatus()===400) throw aiBadResult();
          throw error;
        }
        const rule:AutomationInput={...generated,enabled:false,notifyOnError:true,
          scope:{kind:'projects',projectIds:[input.projectId]}};
        return {feature:'automationDraft',rule};
      },
    };
  }

  private async backlog(actor:Actor,input:Input<'backlogDraft'>,client:AiConnection):Promise<AiTask> {
    await this.project(actor,input.projectId,'issue.create',client);
    return {
      access:{target:{projectId:input.projectId}},context:{specification:input.prompt},
      instructions:'Turn the specification into up to twelve backlog work items. Return only a JSON array of objects with kind '+
        '("epic" or "story"), title and description. For a story under an epic in the array, include epicIndex as the zero-based '+
        'array position of its epic. Keep facts and acceptance requirements from the specification and use concise titles.',
      output:async text=>({feature:'backlogDraft',items:parseGenerated(text,backlogDraft)}),
    };
  }

  private async authorizeInsights(actor:Actor,input:Input<'projectInsights'>,client:AiConnection) {
    await this.project(actor,input.projectId,'issue.view',client);
    if (input.dashboardId) await this.dashboard(actor,input.dashboardId,client);
  }

  private async insights(actor:Actor,input:Input<'projectInsights'>,client:AiConnection):Promise<AiTask> {
    await this.authorizeInsights(actor,input,client);
    const scope=await insightScope(this.access,actor,input.projectId,client);
    const chartLanguage=actor.language??input.language;
    const {charts}=await projectCharts(this.access,actor,input.projectId,input.language,client,baselineGroups);
    const counts={status:chartPoints(charts,'status',input.language),priority:chartPoints(charts,'priority',input.language),
      type:chartPoints(charts,'type',input.language)};
    const now=Date.now();
    const generatedAt=new Date(now).toISOString();
    const access:AiContextAccess={target:{projectId:input.projectId},snapshot:JSON.stringify(scope)};
    return {
      access,
      context:{request:input.prompt??null,total:charts.status.reduce((sum,point)=>sum+point.count,0),counts},
      instructions:[
        'Write project insights based only on the provided full-project counts. Separate observations and suggestions.',
        'Return a JSON object {text,groupBy,title,filters}. groupBy must be status, priority, type, assignee, or null.',
        'Use filters only for relevant user-requested limits. At most five, combined with AND.',
        'Filter examples: {kind:"values",field:"status",values:["Open"]} (status, priority, type or label),',
        '{kind:"lastDays",field:"created",days:7}, {kind:"dates",field:"updated",from:"2025-01-01",to:"2025-01-31"},',
        'or {kind:"text",text:"delivery"}. Dates permit created, updated or resolved fields. Text matches work item titles.',
        'Chart counts are computed separately. In text, do not claim filtered counts or trends unsupported by the provided data.',
        ...(input.dashboardId?[
          'Prepare a dashboard gadget. Also return widget with one of:',
          '{kind:"distribution",field:"status",chart:"bar"} (chart can be bar or pie),',
          '{kind:"matrix",first:"priority",second:"status"} to compare two fields, or',
          '{kind:"createdResolved",days:30,interval:"day"} for creation and resolution over time (day or week, up to 365 days).',
          'Widget fields can be status, priority, type, assignee, or labels. Choose the visualization that fits the request.',
        ]:[]),
      ].join(' '),
      output:async (text,viewer)=>{
        const generated=parseGenerated(text,insightsOutput);
        const {text:summary,groupBy,title,filters:modelFilters}=generated;
        if (input.dashboardId) {
          const widget=dashboardChart(input.projectId,generated);
          if (!widget || widget.source.kind!=='tql') throw aiBadResult();
          try {
            await this.queries.validateGenerated(viewer,widget.source.q);
          } catch (error) {
            if (error instanceof ApiError && error.getStatus()===400) throw aiBadResult();
            throw error;
          }
          return {feature:'projectInsights',text:summary,chart:null,widget,generatedAt};
        }
        let points=groupBy && groupBy!=='assignee' ? counts[groupBy]:[];
        const filters=insightFilters(modelFilters,now);
        if (groupBy && (groupBy==='assignee'||filters.length)) {
          const selected=await this.db.transaction(async ({client:current})=>{
            await current.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
            await this.project(viewer,input.projectId,'issue.view',current);
            await insightScope(this.access,viewer,input.projectId,current,scope);
            return projectCharts(this.access,viewer,input.projectId,chartLanguage,current,[groupBy],filters);
          });
          if (selected.people.length) access.snapshot=JSON.stringify({...scope,people:selected.people});
          points=chartPoints(selected.charts,groupBy,chartLanguage);
        }
        const result=aiOutputSchema.safeParse({
          feature:'projectInsights',text:summary,chart:groupBy?{title,groupBy,points}:null,generatedAt,
        });
        if (!result.success) throw aiBadResult();
        return result.data;
      },
    };
  }
}
