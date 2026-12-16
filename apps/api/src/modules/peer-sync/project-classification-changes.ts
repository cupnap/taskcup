import type {Actor} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {constantNameMatches} from '../../core/issue-constant-text';
import type {IssueConfiguration} from '../issue-config';
import {ProjectWorkTypes} from '../projects';
import {readScheme,WorkflowPublication} from '../workflow';
import type {ProjectDestination} from './project-batch';
import type {SourceEnvironment,SourceType} from './project-environment';
import {reportProblems} from './project-reports';

type Baseline={id:string;name:string;category?:string;level?:string};
type Reference={remote:string;kind:'types'|'statuses';local:string;baseline:Baseline};
export async function matchingTypes(client:Transaction['client'],projectId:string,type:SourceType) {
  const {rows}=await client.query<{id:string;level:string}>(`SELECT t.catalogue_id AS id,c.level FROM issue_types t
    JOIN issue_type_catalogue c ON c.id=t.catalogue_id WHERE t.project_id=$1 AND t.available AND
    (${constantNameMatches('type','t','$2','c')} OR ($3::text IS NOT NULL AND ${constantNameMatches('type','t','$3','c')}))`,
  [projectId,type.name,type.untranslatedName]);
  return rows;
}

export async function rememberClassification(tx:Transaction,site:string,kind:Reference['kind'],local:string,source:Baseline) {
  await tx.client.query(`INSERT INTO peer_project_environment_refs(site_id,kind,remote_id,local_id,baseline) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(site_id,kind,remote_id) DO UPDATE SET baseline=excluded.baseline`,[site,kind,source.id,local,source]);
}

export async function refreshClassification(tx:Transaction,actor:Actor,target:ProjectDestination,env:SourceEnvironment,
  types:ProjectWorkTypes,workflow:WorkflowPublication,global:IssueConfiguration,rights:{types:boolean;statuses:boolean}) {
  const {client}=tx,{siteId,projectId}=target;
  const {rows}=await client.query<Reference>(`SELECT remote_id AS remote,local_id AS local,kind,baseline
    FROM peer_project_environment_refs WHERE site_id=$1 AND kind IN ('statuses','types')`,[siteId]);
  const problems:{id:string;reason:string}[]=[];
  const conflict=(ref:Reference)=>problems.push({id:ref.kind+':'+ref.remote,reason:'conflict'});
  for (const ref of rows) {
    if (ref.kind==='types') {
      const entry=env.types?.find(t=>t.id===ref.remote);
      if (!entry || entry.level==='unknown' || entry.name===ref.baseline.name && entry.level===ref.baseline.level) continue;
      const {rows:[current]}=await client.query<{name:string;version:number;team_project_id:string|null;description:string;icon:string|null;level:string}>(`
        SELECT name,version,team_project_id,description,icon,level FROM issue_type_catalogue
        WHERE id=$1 AND (team_project_id=$2 OR team_project_id IS NULL) AND retired_at IS NULL FOR UPDATE`,[ref.local,projectId]);
      if (!rights.types || current?.name!==ref.baseline.name || entry.level!==ref.baseline.level ||
          (await matchingTypes(client,projectId,entry)).some(type=>type.id!==ref.local)) {
        conflict(ref);continue;
      }
      if (current.team_project_id) await types.update(actor,projectId,ref.local,{version:current.version,name:entry.name});
      else await global.save(actor,'types',{name:entry.name,description:current.description,level:current.level,icon:current.icon},ref.local,current.version);
      await rememberClassification(tx,siteId,'types',ref.local,entry);
    } else {
      const entry=env.statuses?.find(s=>s.id===ref.remote);
      if (!entry) continue;
      const state=await readScheme(client,projectId,'update');
      const current=state.live.statuses.find(s=>s.id===ref.local);
      if (current) target.mapping.statuses[entry.id]=current.name;
      if (entry.name===ref.baseline.name && entry.category===ref.baseline.category) continue;
      if (!rights.statuses || !current || current.name!==ref.baseline.name || current.category.replace('_','-')!==ref.baseline.category ||
          state.draft || state.live.statuses.some(s=>s.id!==current.id && s.name.toLowerCase()===entry.name.toLowerCase())) {
        conflict(ref);continue;
      }
      current.name=entry.name;
      current.category=entry.category==='in-progress'?'in_progress':entry.category;
      const draft=await workflow.save(actor,projectId,{version:state.version,scheme:state.live});
      await workflow.publish(actor,projectId,{version:draft.version},{publishEvent:false});
      target.mapping.statuses[entry.id]=entry.name;
      await rememberClassification(tx,siteId,'statuses',ref.local,entry);
    }
  }
  await reportProblems(tx,siteId,problems);
}
