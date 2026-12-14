import {Inject, Injectable} from '@nestjs/common';
import {formAutomationActions,type Actor, type AutomationInput, type AutomationRule, type Page, type automationPortableRuleSchema} from '@taskcup/shared';
import {type PoolClient} from 'pg';
import type {z} from 'zod';
import {AccessService, ApiError, Database,wakeWorkOnCommit,type Transaction} from '../../core';
import {byName,queryPage} from '../../core/pagination';
import {admittedAccount} from '../../core/selectable-people';
import {auditContext} from '../../core/audit';

import {validateAutomationTrigger} from './triggers';
import {requireLiveMutationToken} from '../../core/token-admission';
import {lockStoredQueryFields,QueryService,registerStoredQueryDependencies} from '../query';
import {BoardConfig} from '../boards';
import {AutomationAccount} from './account';
import {registeredAction} from './registry';
import {portable} from './portable';
import {patternMatch,storedSmartPatterns} from './smart';
import {isAutomationOutgoing,validateAutomationOutgoing} from './outgoing-config';
import {requireRuleDelegation,type RuleDelegation} from './owner';
import {pluginProcessCatalog, resolvePluginProcesses} from '../../core/plugin-process';

export const ruleColumns = `id,name,enabled,folder,labels,actor_id AS "actorId",owner_id AS "ownerId",project_id AS "projectId",
  webhook_secret_hash IS NOT NULL AS "webhookConfigured",
  version,allow_rule_trigger AS "allowRuleTrigger",actor_mode AS "actorMode",notify_on_error AS "notifyOnError",trigger,steps,CASE WHEN project_ids IS NULL THEN '{"kind":"global"}'::jsonb
  ELSE jsonb_build_object('kind','projects','projectIds',project_ids) END AS scope`;
export const missingRule = () => new ApiError(404,'NOT_FOUND','Rule not found');
export type AutomationPage = {limit:number;cursor?:string};

export function ruleQueries({trigger,steps}: Pick<AutomationInput,'trigger'|'steps'>) {
  const queries = new Set<string>();
  if (trigger.kind==='scheduled' && trigger.tql) queries.add(trigger.tql);
  for (const step of steps) {
    if ((step.kind==='condition' || step.kind==='if') && step.condition.kind==='tql') queries.add(step.condition.query);
    if ((step.kind==='condition' || step.kind==='if') && step.condition.kind==='related' && step.condition.query) queries.add(step.condition.query);
    if (step.kind==='lookupIssues') queries.add(step.query);
    if (step.kind==='branch' && step.relation==='tql' && step.query) queries.add(step.query);
  }
  return [...queries];
}


@Injectable()
export class AutomationRules {
  constructor(@Inject(Database) readonly db: Database,@Inject(AccessService) private readonly access: AccessService,
    @Inject(QueryService) private readonly queries:QueryService,@Inject(AutomationAccount) private readonly account:AutomationAccount,
    @Inject(BoardConfig) private readonly boards:BoardConfig) {}

  list(projectId:string|null,page:AutomationPage & {folder?:string;label?:string}):Promise<Page<AutomationRule>> {
    const values:string[]=[];
    const filters=['NOT deleted'];
    if(projectId)filters.push('project_id=$'+values.push(projectId));
    if(page.folder)filters.push('folder=$'+values.push(page.folder));
    if(page.label)filters.push('labels @> ARRAY[$'+values.push(page.label)+']::text[]');
    return queryPage<AutomationRule>(this.db,{sql:`SELECT ${ruleColumns} FROM automation_rules WHERE ${filters.join(' AND ')}`,
      values,cursorContext:JSON.stringify(['automation.rules',projectId,page.folder,page.label])},page,byName);
  }

  pluginActions(projectId:string|null,page:AutomationPage) {
    return queryPage(this.db,pluginProcessCatalog(projectId?[projectId]:null,['automationActions']),page,
      {keys:[{column:'pluginKey'}],id:{column:'moduleKey'}});
  }

  async get(project:string|null,id:string,client:Pick<PoolClient,'query'>=this.db.pool,lock=false) {
    const {rows:[rule]} = await client.query<AutomationRule>(`SELECT ${ruleColumns} FROM automation_rules
      WHERE id=$1 AND NOT deleted AND ($2::uuid IS NULL OR project_id=$2) ${lock?'FOR UPDATE':''}`,[id,project]);
    if (!rule) throw missingRule();
    return rule;
  }

  async save(manager:Actor,project:string|null,input:AutomationInput,id?:string,version?:number,{announce=true}={}) {
    validateAutomationTrigger(input.trigger,project);
    for (const step of input.steps) {
      if ((step.kind==='condition' || step.kind==='if') && step.condition.kind==='attachments' && step.condition.resource==='forms')
        throw new ApiError(400,'AUTOMATION_ACTION','Forms are unavailable');
      if (step.kind==='extension') {
        if (!project && formAutomationActions.some(name=>name===step.name))
          throw new ApiError(400,'INVALID_INPUT','Form actions require a project automation rule');
        if (isAutomationOutgoing(step.name)) validateAutomationOutgoing(step.name,step.config);
        else registeredAction(step.name,step.config,this.db);
      }
    }
    return this.db.transaction(async tx=>{
      await this.lockManagement(tx,manager,project);
      const old = id ? await this.get(project,id,tx.client,true) : undefined;
      if (old && old.version!==version) throw new ApiError(409,'CONFLICT','Rule was changed');
      const projectId = old?.projectId ?? project;
      const scope = input.scope ?? old?.scope ?? (projectId?{kind:'projects' as const,projectIds:[projectId]}:{kind:'global' as const});
      const ids = scope.kind==='projects'?scope.projectIds:null;
      if (projectId && (ids?.length!==1 || ids[0]!==projectId))
        throw new ApiError(400,'INVALID_INPUT','Project rules must stay within their project');
      if (ids && (await tx.client.query('SELECT id FROM projects WHERE id=ANY($1) AND NOT archived FOR SHARE',[ids])).rowCount!==ids.length)
        throw new ApiError(404,'NOT_FOUND','Project not found');
      await requireLiveMutationToken(tx.client,manager,projectId??undefined);
      const references=input.steps.flatMap(step=>step.kind==='pluginAction'?[{ref:step,kind:'automationActions' as const}]:[]);
      const targets=await resolvePluginProcesses(tx.client,ids,references,true);
      for (const target of targets) {
        if (!target) throw new ApiError(400,'AUTOMATION_ACTION','An app action is unavailable in this rule scope');
        target.ref.installationId=target.plugin.id;
      }
      const mode=input.actorMode ?? (input.actorId===undefined ? old?.actorMode : 'user') ?? 'user';
      const actorId=mode==='automation' ? await this.account.resolve(tx) : input.actorId ?? old?.actorId ?? manager.id;
      const ownerId = input.ownerId ?? old?.ownerId ?? manager.id;
      await this.requireDelegation(manager,{actorMode:mode,projectId,actorId,ownerId},tx);
      if (input.trigger.kind==='events' && input.trigger.boardId) {
        const board=await this.boards.readable(manager,input.trigger.boardId,tx.client);
        if (ids && !ids.includes(board.projectId)) throw new ApiError(404,'NOT_FOUND','Board not found');
      }
      const patterns=new Set(storedSmartPatterns(input.steps));
      if (input.trigger.kind==='events' && input.trigger.namePattern) patterns.add(input.trigger.namePattern);
      for (const step of input.steps) {
        if ((step.kind==='condition' || step.kind==='if') && step.condition.kind==='smart' && step.condition.operator==='matches'
          && !step.condition.right.includes('{{')) patterns.add(step.condition.right);
        if (step.kind==='extension' && step.name==='automation.delete-attachment' && step.config.pattern
          && !step.config.pattern.includes('{{')) patterns.add(step.config.pattern);
      }
      if(patterns.size>64) throw new ApiError(400,'INVALID_INPUT','Too many regular expressions in this rule');
      for (const pattern of patterns) await patternMatch(tx,'',pattern);
      const queries = ruleQueries(input);
      const bindings: Awaited<ReturnType<QueryService['validateInTransaction']>> = [];
      for (const person of new Set([actorId,ownerId])) {
        const {rows:[user]} = await tx.client.query<{sysadmin:boolean}>(
          `SELECT sysadmin FROM users WHERE id=$1 AND ${admittedAccount('users')} FOR SHARE`,[person]);
        if (!user) throw new ApiError(404,'NOT_FOUND','Account not found');
        // An administrator may configure service rules before assigning the account a project role.
        // Validate literals against the owner's catalogue and recheck both readers at execution.
        if (mode==='user' || person===ownerId) {
          for (const q of queries)
            bindings.push(...await this.queries.validateInTransaction(tx.client,{id:person,sysadmin:user.sysadmin,sessionId:''},q));
        }
        if (projectId && (mode==='user' || person===ownerId) && !await this.access.can({id:person,sysadmin:user.sysadmin,sessionId:''},'project.view',{projectId},tx.client))
          throw new ApiError(404,'NOT_FOUND','Account not found');
      }
      await lockStoredQueryFields(tx.client,bindings);
      const folder=input.folder===undefined ? old?.folder??null : input.folder;
      const labels=input.labels??old?.labels??[];
      const values=[input.name,input.enabled,actorId,ownerId,input.notifyOnError,ids,JSON.stringify(input.trigger),JSON.stringify(input.steps),
        mode,input.allowRuleTrigger??old?.allowRuleTrigger??false,folder,labels];
      const {rows:[rule]} = id ? await tx.client.query<AutomationRule>(
        `UPDATE automation_rules SET name=$1,enabled=$2,actor_id=$3,owner_id=$4,notify_on_error=$5,project_ids=$6,
         trigger=$7,steps=$8,actor_mode=$9,allow_rule_trigger=$10,folder=$11,labels=$12,
         webhook_secret_hash=CASE WHEN $7::jsonb->>'kind'='webhook' AND actor_id=$3 AND owner_id=$4 AND project_ids IS NOT DISTINCT FROM $6
           THEN webhook_secret_hash END,
         version=version+1,activated_at=clock_timestamp(),scheduled_minute=NULL WHERE id=$13 RETURNING ${ruleColumns}`,[...values,id])
        : await tx.client.query<AutomationRule>(`INSERT INTO automation_rules(name,enabled,actor_id,owner_id,notify_on_error,project_ids,trigger,steps,actor_mode,allow_rule_trigger,folder,labels,project_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING ${ruleColumns}`,[...values,projectId]);
      if (input.enabled && input.trigger.kind==='scheduled') wakeWorkOnCommit(tx.client,'automation_rules');
      if(announce) tx.publish({type:'automation.rule.changed',payload:{ruleId:rule!.id,projectId:projectId??undefined,operation:id?'update':'create'}});
      return rule!;
    });
  }

  async lockManagement(tx:Transaction,manager:Actor,project:string|null) {
    await this.access.lockPermissionChanges(tx.client,'shared');
    if(project) await this.access.requireProject(manager,'automation.manage',project,tx.client,undefined,'write');
    else if(!await this.access.can(manager,'automation.admin',{},tx.client,'write'))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
  }

  requireDelegation(manager:Actor,rule:RuleDelegation,tx:Transaction) {
    return requireRuleDelegation(this.access,manager,rule,tx);
  }

  async toggle(manager:Actor,project:string|null,id:string,input:{enabled:boolean;version:number}) {
    return this.db.transaction(async tx=>{
      await this.lockManagement(tx,manager,project);
      const old=await this.get(project,id,tx.client,true);
      if(old.version!==input.version)throw new ApiError(409,'CONFLICT','Rule was changed');
      await requireLiveMutationToken(tx.client,manager,old.projectId??undefined);
      if(input.enabled)await this.requireDelegation(manager,old,tx);
      if (old.enabled===input.enabled) return old;
      const {rows:[rule]}=await tx.client.query<AutomationRule>(`UPDATE automation_rules SET enabled=$2,version=version+1,
        scheduled_minute=NULL,activated_at=clock_timestamp() WHERE id=$1 RETURNING ${ruleColumns}`,[id,input.enabled]);
      if (input.enabled && old.trigger.kind==='scheduled') wakeWorkOnCommit(tx.client,'automation_rules');
      tx.publish({type:'automation.rule.changed',payload:{ruleId:id,projectId:old.projectId??undefined,operation:'update'}});
      return rule!;
    });
  }

  async copy(manager:Actor,project:string|null,id:string,name:string) {
    return this.db.transaction(async tx=>{
      await this.lockManagement(tx,manager,project);
      const rule=await this.get(project,id,tx.client);
      return this.save(manager,rule.projectId,{...portable(rule),name,enabled:false,scope:rule.scope});
    });
  }

  async import(manager:Actor,project:string|null,rules:z.infer<typeof automationPortableRuleSchema>[]) {
    return this.db.transaction(async tx=>{
      const imported=[];
      for(const rule of rules) imported.push(await this.save(manager,project,{...rule,enabled:false},undefined,undefined,{announce:false}));
      tx.publish({type:'automation.rule.changed',payload:{ruleId:imported[0]!.id,ruleIds:imported.map(rule=>rule.id),
        projectId:project??undefined,operation:'create'}});
      const audit=auditContext.getStore();
      if (audit && imported.length===1) audit.objectId=imported[0]!.id;
      return imported;
    });
  }

  async remove(manager:Actor,project:string|null,id:string) {
    return this.db.transaction(async tx=>{
      const rule=await this.get(project,id,tx.client,true);
      await requireLiveMutationToken(tx.client,manager,rule.projectId??undefined);
      await tx.client.query('UPDATE automation_rules SET deleted=true,enabled=false,version=version+1,webhook_secret_hash=NULL WHERE id=$1',[id]);
      tx.publish({type:'automation.rule.changed',payload:{ruleId:id,projectId:rule.projectId??undefined,operation:'delete'}});
    });
  }
}

registerStoredQueryDependencies('automation-rule', async ({client,access,actor,bind,read}) => {
  const projects = access.accessibleProjects(actor,'automation.manage','read');
  const visibleProjects = bind(projects.sql,projects.values);
  const system = bind('$1',[await access.can(actor,'automation.admin',{},client,'read')]);
  const rows = await read<Pick<AutomationInput,'trigger'|'steps'> & {
    id:string;name:string;projectId:string|null;readable:boolean;
  }>(`SELECT r.id,r.name,r.trigger,r.steps,
    CASE WHEN cardinality(r.project_ids)=1 THEN r.project_ids[1] END AS "projectId",
    CASE WHEN r.project_id IS NULL THEN ${system}::boolean
      ELSE r.project_id IN (SELECT id FROM (${visibleProjects}) allowed) END AS readable
    FROM automation_rules r WHERE NOT r.deleted`);
  return rows.map(({trigger,steps,...resource}) => ({...resource,queries:ruleQueries({trigger,steps})}));
});
