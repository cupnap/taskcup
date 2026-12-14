import {createHash, randomUUID} from 'node:crypto';
import {Inject, Injectable} from '@nestjs/common';
import {z} from 'zod';
import type {Actor, IssuePatch, WorkflowEdge} from '@taskcup/shared';
import {AccessService, ApiError, Database, type Transaction} from '../../core';
import {appendAudit} from '../../core/audit';
import {integrationSignature} from '../../core/integration-signature';
import {siteOutbound} from '../../core/outbound';
import {resolvePluginProcesses, type ProcessReference} from '../../core/plugin-process';
import {pluginSigningKey} from '../../core/plugin-signing';
import {enqueuePluginAction} from '../../core/plugin-runtime';
import {requireLiveMutationToken} from '../../core/token-admission';
import {unavailableWorkflowPlugin, workflowCheckDeadline, workflowDecisions} from '../../core/workflow-checks';
import type {IssueConnection, TransitionSubject} from '../issues';
import {SecretStore} from '../secrets';

const decision=z.object({allowed:z.boolean()}).strict();
type RuleKind = 'conditions' | 'validators';
type Target = NonNullable<Awaited<ReturnType<typeof resolvePluginProcesses>>[number]>;
type Revision = {revision:string;workflow:string};

async function issueRevision(client:IssueConnection,id:string) {
  const {rows:[row]}=await client.query<Revision>(`
    SELECT extract(epoch FROM i.updated_at)::text AS revision,md5(w.live::text) AS workflow
    FROM issues i JOIN workflow_schemes w ON w.project_id=i.project_id WHERE i.id=$1`,[id]);
  return row;
}

export function workflowPluginRefs(edge:WorkflowEdge,kind?:RuleKind):ProcessReference[] {
  return [
    ...(kind!=='validators' ? (edge.pluginConditions??[]).map(ref=>({ref,kind:'conditions' as const})) : []),
    ...(kind!=='conditions' ? (edge.pluginValidators??[]).map(ref=>({ref,kind:'validators' as const})) : []),
    ...(!kind ? (edge.pluginPostFunctions??[]).map(ref=>({ref,kind:'postFunctions' as const})) : []),
  ];
}

export async function bindWorkflowPluginRules(client:IssueConnection,projectIds:string[]|null,edges:WorkflowEdge[]) {
  const targets=await resolvePluginProcesses(client,projectIds,edges.flatMap(edge=>workflowPluginRefs(edge)),true);
  for (const target of targets) {
    if (!target) throw new ApiError(400,'WORKFLOW_PLUGIN_UNKNOWN','A workflow app module is unavailable');
    target.ref.installationId=target.plugin.id;
  }
}

@Injectable()
export class PluginWorkflowRules {
  constructor(@Inject(Database) private readonly db:Database, @Inject(AccessService) private readonly access:AccessService,
    @Inject(SecretStore) private readonly secrets:SecretStore) {}

  private async permitted(target:Target,actor:Actor,issue:TransitionSubject,client:IssueConnection) {
    const person=await this.access.currentDirectoryActor(actor,client);
    if (!person) return false;
    const plugin=await this.access.pluginServiceActor(target.plugin.id,client);
    if (!plugin) return false;
    const scope={projectId:issue.projectId,issueId:issue.id};
    return await this.access.can(person,'issue.transition',scope,client) &&
      await this.access.can(plugin,'issue.view',scope,client,'read');
  }

  private async request(target:Target, actor:Actor, issue:TransitionSubject, statusId:string, revision:string, signal:AbortSignal,
    proposal?:Record<string,unknown>) {
    try {
      const client=this.db.pool;
      const [fresh]=await resolvePluginProcesses(client,[issue.projectId],[target]);
      if (!fresh || fresh.plugin.id!==target.plugin.id || fresh.plugin.generation!==target.plugin.generation ||
          !await this.permitted(fresh,actor,issue,client)) return 'unavailable';
      await requireLiveMutationToken(client,actor,issue.projectId);
      const secret=await this.secrets.read(client,{namespace:'plugin-signing',reference:target.plugin.id});
      if (!secret) return 'unavailable';
      const body=JSON.stringify({
        id:randomUUID(),installationId:target.plugin.id,version:target.plugin.manifest.version,
        event:target.kind,key:target.module.key,projectId:issue.projectId,issueId:issue.id,
        statusId:issue.statusId,destinationStatusId:statusId,typeId:issue.typeId,revision,config:target.ref.config??{},
        ...(proposal && {proposal}),
      });
      const signed=integrationSignature(body,Math.floor(Date.now()/1000),[pluginSigningKey(secret,'workflow')]);
      const result=await siteOutbound(client).request(new URL(target.module.path,target.plugin.manifest.baseUrl).href,{
        method:'POST',body,headers:{'content-type':'application/json','x-taskcup-signature':signed},captureBytes:1025,
        signal:AbortSignal.any([signal,AbortSignal.timeout(350)]),
      });
      if (result.status!==200 || result.body.length>1024) return 'unavailable';
      return decision.parse(JSON.parse(result.body.toString('utf8'))).allowed ? 'allowed' : 'denied';
    } catch {
      // An external error body can contain credentials or private provider data.
      return 'unavailable';
    }
  }

  async visible(issue:TransitionSubject,actor:Actor,edges:readonly WorkflowEdge[],client:IssueConnection,filterAppChoices=false) {
    if (client!==this.db.pool && (!filterAppChoices || edges.length<2)) return edges;
    const configurable=edges.filter(edge=>edge.pluginConditions?.length);
    if (!configurable.length) return edges;
    if (client!==this.db.pool) return this.availableAfterChecks(issue,actor,edges,configurable,client);
    const signal=AbortSignal.timeout(workflowCheckDeadline);
    const allowed=new Set<string>();
    let budget=12;
    for (const edge of configurable) {
      const refs=workflowPluginRefs(edge,'conditions');
      const targets=await resolvePluginProcesses(client,[issue.projectId],refs);
      let passes=true;
      for (const [index,target] of targets.entries()) {
        const result=target && !signal.aborted && budget>0
          ? await this.request(target,actor,issue,edge.to,'',signal) : 'unavailable';
        if (target) budget--;
        if (result!=='allowed' && (result!=='unavailable' || refs[index]?.ref.onUnavailable!=='skip')) {
          passes=false;
          break;
        }
      }
      if (passes) allowed.add(edge.to);
    }
    return edges.filter(edge=>!edge.pluginConditions?.length || allowed.has(edge.to));
  }

  private async availableAfterChecks(issue:TransitionSubject,actor:Actor,edges:readonly WorkflowEdge[],
    configurable:WorkflowEdge[],client:IssueConnection) {
    const row=await issueRevision(client,issue.id);
    if (!row) throw unavailableWorkflowPlugin();
    const allowed=new Set<string>();
    for (const edge of configurable) {
      try {
        await this.check(client,issue,actor,edge,'conditions',row);
        allowed.add(edge.to);
      } catch (error) {
        const result=error instanceof ApiError ? error.getResponse() as {error:{code:string}} : undefined;
        if (!result || !['ISSUE_TRANSITION_UNAVAILABLE','WORKFLOW_PLUGIN_UNAVAILABLE'].includes(result.error.code)) throw error;
      }
    }
    return edges.filter(edge=>!edge.pluginConditions?.length || allowed.has(edge.to));
  }

  async before(tx:Transaction,issue:TransitionSubject,actor:Actor,edge:WorkflowEdge,fields?:IssuePatch) {
    if (!edge.pluginConditions?.length && !edge.pluginValidators?.length) return;
    const {client}=tx;
    const scope={projectId:issue.projectId,issueId:issue.id};
    await this.access.requireProject(actor,'issue.transition',scope.projectId,client,scope.issueId,'write');
    await requireLiveMutationToken(client,actor,scope.projectId);
    const row=await issueRevision(client,issue.id);
    if (!row) throw unavailableWorkflowPlugin();
    for (const kind of ['conditions','validators'] as const) {
      const skipped=await this.check(client,issue,actor,edge,kind,row,fields);
      for (const ref of skipped) await appendAudit(client,undefined,{
        action:'plugins.workflow.skip',actorId:actor.id,via:'system',credentialId:null,ip:null,userAgent:'other',
        objectId:issue.id,projectId:issue.projectId,pluginKey:ref.pluginKey,
        details:{method:'INTERNAL',route:'workflow/'+kind+'/'+ref.moduleKey},
      });
    }
  }

  private async check(client:IssueConnection,issue:TransitionSubject,actor:Actor,edge:WorkflowEdge,
    kind:RuleKind,row:Revision,fields?:IssuePatch) {
    const refs=workflowPluginRefs(edge,kind);
    if (!refs.length) return [];
    const targets=await resolvePluginProcesses(client,[issue.projectId],refs,true);
    const checks=[];
    const skipped=[];
    for (const [index,target] of targets.entries()) {
      const {ref}=refs[index]!;
      if (!target || !await this.permitted(target,actor,issue,client)) {
        if (ref.onUnavailable!=='skip') throw unavailableWorkflowPlugin();
        skipped.push(ref);
        continue;
      }
      // Only a field explicitly declared in the installed validator is included.
      // Body fields such as description content and custom extensions are excluded.
      const requested=kind==='validators'
        ? target.plugin.manifest.process?.validators?.find(module=>module.key===target.module.key)?.proposedFields : undefined;
      const proposal=fields && requested?.length ? Object.fromEntries(requested.flatMap(field=>
        fields[field]===undefined?[]:[[field,fields[field]]])) : undefined;
      const key=createHash('sha256').update(JSON.stringify([target.plugin.id,target.plugin.generation,kind,target.ref,
        actor.id,issue.id,issue.statusId,issue.typeId,edge.to,row.revision,row.workflow,proposal])).digest('hex');
      checks.push({key,ref,evaluate:(signal:AbortSignal)=>this.request(target,actor,issue,edge.to,row.revision,signal,proposal)});
    }
    if (!checks.length) return skipped;
    const results=workflowDecisions(actor.id+'/'+issue.id+'/'+edge.to,row.revision+'/'+row.workflow,checks);
    for (const [index,result] of results.entries()) {
      if (result==='allowed') continue;
      if (result==='unavailable') {
        const {ref}=checks[index]!;
        if (ref.onUnavailable!=='skip') throw unavailableWorkflowPlugin();
        skipped.push(ref);
        continue;
      }
      if (kind==='conditions')
        throw new ApiError(409,'ISSUE_TRANSITION_UNAVAILABLE','This issue cannot transition to that status');
      throw new ApiError(422,'WORKFLOW_PLUGIN_VALIDATION','A workflow app rejected this transition');
    }
    return skipped;
  }

  async after(tx:Transaction,issue:TransitionSubject,actor:Actor,edge:WorkflowEdge) {
    const refs=(edge.pluginPostFunctions??[]).map(ref=>({ref,kind:'postFunctions' as const}));
    const targets=await resolvePluginProcesses(tx.client,[issue.projectId],refs);
    for (const [index,target] of targets.entries()) {
      const {pluginKey,moduleKey,config}=refs[index]!.ref;
      const queued=!!target && await this.permitted(target,actor,issue,tx.client) &&
        await enqueuePluginAction(tx,{pluginKey,moduleKey,config,kind:'postFunctions',projectId:issue.projectId,
          issueId:issue.id,actorId:actor.id,transition:{sourceStatusId:issue.statusId,destinationStatusId:edge.to}});
      // The transition stays committed. An app that is gone, denied or over its queue limit is recorded.
      if (!queued) await appendAudit(tx.client,undefined,{
        action:'plugins.workflow.skip',actorId:actor.id,via:'system',credentialId:null,ip:null,userAgent:'other',
        objectId:issue.id,projectId:issue.projectId,pluginKey,details:{method:'INTERNAL',route:'workflow/postFunctions/'+moduleKey},
      });
    }
  }
}
