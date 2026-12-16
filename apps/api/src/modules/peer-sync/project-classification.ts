import {Inject,Injectable} from '@nestjs/common';
import {createProjectWorkTypeSchema,type Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {reportProblems} from './project-reports';
import {AccessService,parse,type Transaction} from '../../core';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {IssueConfiguration} from '../issue-config';
import {ProjectWorkTypes} from '../projects';
import {WorkflowPublication} from '../workflow';
import type {ProjectDestination} from './project-batch';
import type {SourceEnvironment} from './project-environment';
import {matchingTypes,rememberClassification,refreshClassification} from './project-classification-changes';
import {constantText} from '../../core/issue-constant-text';

export async function classificationRights(client:PoolClient,actor:Actor,access:AccessService,projectId:string) {
  const {rows:[row]}=await client.query<{team:boolean;system:boolean;editable:boolean}>(`SELECT p.management='team' AS team,
    s.system_default AS system,w.shared_scheme_id IS NULL AND w.shared_migration_id IS NULL AND w.draft IS NULL AND
    jsonb_array_length(w.live->'workflows')=1 AS editable FROM projects p JOIN issue_config_projects cfg ON cfg.project_id=p.id
    JOIN issue_config_schemes s ON s.id=cfg.type_scheme_id JOIN workflow_schemes w ON w.project_id=p.id WHERE p.id=$1`,[projectId]);
  return {team:!!row?.team,types:!!row && (row.team?await access.can(actor,'project.update',{projectId},client,'write'):
    row.system && await access.can(actor,'issue-config.manage',{},client,'write')),
    statuses:!!row?.editable && await access.can(actor,'workflow.manage',{projectId},client,'write')};
}

@Injectable()
export class ProjectClassification {
  constructor(@Inject(AccessService) private readonly access:AccessService,@Inject(WorkflowPublication) private readonly workflow:WorkflowPublication,
    @Inject(ProjectWorkTypes) private readonly types:ProjectWorkTypes,@Inject(IssueConfiguration) private readonly global:IssueConfiguration) {}

  async resolve(tx:Transaction,actor:Actor,target:ProjectDestination,env:SourceEnvironment) {
    const {client}=tx,{projectId,mapping}=target;
    const types=env.types??[];
    const statuses=env.statuses?.filter(s=>!Object.hasOwn(mapping.statuses,s.id))??[];
    if (!env.types?.length && !env.statuses?.length) return;
    await lockIssueConfiguration(client,env.types?.length?'write':'read');
    await lockProjectIssueConfiguration(client,projectId,'write');
    const rights=await classificationRights(client,actor,this.access,projectId);
    await refreshClassification(tx,actor,target,env,this.types,this.workflow,this.global,rights);
    const problems:{id:string;reason:string;warnings?:string[]}[]=[];
    const known=types.filter(type=>type.level && type.level!=='unknown').map(type=>'types:'+type.id);
    if (known.length) await client.query(`DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_id=ANY($2)
      AND reason='unmapped' AND warning_codes=ARRAY['unknown-type-level']`,[target.siteId,known]);
    for (const type of types) {
      if (type.level==='unknown') {
        problems.push({id:'types:'+type.id,reason:'unmapped',warnings:['unknown-type-level']});
        continue;
      }
      if (Object.hasOwn(mapping.types,type.id)) continue;
      const matches=await matchingTypes(client,projectId,type);
      const compatible=matches.filter(row=>!type.level || row.level===type.level);
      if (compatible.length===1) {mapping.types[type.id]=compatible[0]!.id;continue;}
      if (!rights.types || matches.length) {problems.push({id:'types:'+type.id,reason:'unmapped'});continue;}
      const input=parse(createProjectWorkTypeSchema,{name:type.name,level:type.level??'standard'});
      const entry=rights.team?await this.types.create(actor,projectId,input):await this.global.save(actor,'types',input);
      mapping.types[type.id]=entry.id;
      await rememberClassification(tx,target.siteId,'types',entry.id,type);
    }
    for (const status of statuses) {
      const category=status.category==='in-progress'?'in_progress':status.category;
      const match=await client.query<{name:string;category:string}>(`SELECT name,category FROM issue_statuses s WHERE project_id=$1 AND NOT retiring
        AND (lower(name)=lower($2) OR lower(${constantText('s',"'en'")})=lower($2))`,[projectId,status.name]);
      if (match.rows.length===1 && match.rows[0]!.category===category) {mapping.statuses[status.id]=match.rows[0]!.name;continue;}
      if (match.rowCount || !rights.statuses) {problems.push({id:'statuses:'+status.id,reason:'unmapped'});continue;}
      await this.workflow.appendLocalStatus(tx,actor,projectId,status.name,category);
      mapping.statuses[status.id]=status.name;
      const {rows:[local]}=await client.query<{id:string}>('SELECT id FROM issue_statuses WHERE project_id=$1 AND name=$2',[projectId,status.name]);
      await rememberClassification(tx,target.siteId,'statuses',local!.id,status);
    }
    await reportProblems(tx,target.siteId,problems);
  }
}
