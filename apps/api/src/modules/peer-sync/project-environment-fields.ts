import {canonicalJson,type Actor,type CustomFieldKind} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError,type AccessService,type Transaction} from '../../core';
import {CustomFieldDefinitions} from '../customfields';
import type {SourceField} from './project-environment';
import type {EnvironmentDestination,EnvironmentWriter} from './project-environment-write';
import type {OptionLabels} from './project-environment-fields-options';
import {settleUnlistedFields} from './project-environment-fields-unlisted';
import {writeFieldValues} from './project-environment-fields-values';
import {reportCatalogueGaps} from './project-environment-gaps';
import {reportProblems} from './project-reports';
import type {PeerSyncStore} from './sync-store';

export function fieldKind(field:SourceField):CustomFieldKind {
  switch(field.kind) {
    case 'people':return field.multiple?'users':'user';
    case 'groups':return field.multiple?'groups':'group';
    case 'versions':return field.multiple?'versions':'version';
    case 'paragraph':case 'unknown':return 'textarea';
    case 'single':return 'select';
    case 'multiple':return 'multiselect';
    default:return field.kind;
  }
}

// External directory IDs cannot be written into a local user, group or project reference.
// Preserve display names unless a native reference field was explicitly selected. Assignees are mapped people, and the
// report names those without an account.
function createdKind(field:SourceField):CustomFieldKind {
  return field.service!=='assignees' && ['people','groups','project'].includes(field.kind)?'textarea':fieldKind(field);
}

async function originOf(client:PoolClient,siteId:string) {
  const {rows:[row]}=await client.query<{provider:string;origin:string}>(`SELECT s.provider,
    coalesce(p.origin,s.base_url) AS origin FROM peer_sites s LEFT JOIN oauth_peers p ON p.id=s.oauth_peer_id WHERE s.id=$1`,[siteId]);
  return row;
}
export async function fieldTargets(client:PoolClient,access:AccessService,actor:Actor,projectId:string,sourceSiteId?:string,existingProject=false) {
  const global=await access.can(actor,'customfields.global',{},client,'write');
  const project=await access.can(actor,'customfields.manage',{projectId},client,'write');
  const view=await access.can(actor,'issue.view',{projectId},client,'read');
  const {rows:targets}=await client.query<{id:string;name:string;kind:CustomFieldKind}>(`SELECT id,name,kind FROM customfield_definitions d
    WHERE $3 AND ($2 OR owner_project_id IS NULL AND cardinality(project_ids)=0 AND cardinality(type_ids)=0)
    AND plugin_type IS NULL AND kind NOT IN ('hidden-switch','readonly') AND EXISTS (
      SELECT FROM issue_types it WHERE it.project_id=$1 AND it.available AND customfield_visible(d,$1,it.id)
    ) ORDER BY name,id`,[projectId,existingProject,view]);
  const tenant=sourceSiteId?await originOf(client,sourceSiteId):undefined;
  const existing:Record<string,string>=Object.create(null) as Record<string,string>;
  if (tenant) {
    const {rows}=await client.query<{remote_id:string;field_id:string}>(`SELECT remote_id,field_id FROM peer_source_global_fields
      WHERE provider=$1 AND origin=$2 AND field_id=ANY($3::uuid[])`,[tenant.provider,tenant.origin,targets.map(t=>t.id)]);
    for (const row of rows) existing[row.remote_id]=row.field_id;
  }
  if (existingProject && sourceSiteId) {
    const {rows}=await client.query<{remote_id:string;local_id:string}>(`SELECT r.remote_id,r.local_id FROM peer_project_passes p
      JOIN peer_sites s ON s.id=p.site_id JOIN peer_project_environment_refs r ON r.site_id=p.site_id AND r.kind='field'
      WHERE p.source_site_id=$1 AND s.project_id=$2 AND r.local_id=ANY($3::uuid[])`,[sourceSiteId,projectId,targets.map(t=>t.id)]);
    for (const row of rows) existing[row.remote_id]=row.local_id;
  }
  return {targets,global,project,existing};
}

type CatalogRef={id:string;local:string;baseline:{owned:boolean;field:SourceField;name:string;labels?:OptionLabels}};
async function saveField(tx:Transaction,actor:Actor,target:EnvironmentDestination,field:SourceField,store:PeerSyncStore,id?:string) {
  const definitions=new CustomFieldDefinitions(store.db,store.access);
  const kind=createdKind(field);
  const base=field.name.replace(/[\0\p{Cs}]/gu,'').trim()||field.id;
  const owner=field.global?null:target.projectId;
  for (let trial=1;;trial++) {
    const suffix=trial===1?'':' ('+trial+')';
    const name=base.slice(0,120-suffix.length)+suffix;
    try {
      return await store.db.withEventSink({...tx,publish:()=>{}},()=>definitions.save(actor,owner,id?{name}:{name,kind,
        ...(['text','textarea'].includes(kind)?{renderer:field.kind==='paragraph'?'rich':'plain'}:{})},id));
    } catch (error) {
      if (!(error instanceof ApiError) || (error.getResponse() as {error:{code:string}}).error.code!=='CUSTOMFIELD_DUPLICATE_NAME') throw error;
    }
  }
}

const catalog:NonNullable<EnvironmentWriter['catalog']>=async(tx,actor,target,env,store)=>{
  await reportCatalogueGaps(tx,target,env);
  await settleUnlistedFields(tx,target,env);
  if (!env.fields?.length) return;
  const fields=env.fields.filter(f=>f.readable!==false && f.service!=='rank' && f.service!=='sprint');
  const {client}=tx;
  const unverified=env.fields.filter(f=>f.unverified).map(f=>'field:'+f.id);
  await client.query("DELETE FROM peer_project_reports WHERE site_id=$1 AND reason='unverified-field' AND remote_id<>ALL($2)",[target.siteId,unverified]);
  await reportProblems(tx,target.siteId,unverified.map(id=>({id,reason:'unverified-field'})));
  await client.query("DELETE FROM peer_project_reports WHERE site_id=$1 AND reason='incompatible-field'",[target.siteId]);
  const tenant=await originOf(client,target.sourceId??target.siteId);
  if (!tenant) return;
  // Serialize first discovery across independent transfers without locking other providers.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('peer-source-fields:'||$1,0))",[canonicalJson(tenant)]);
  const {targets,global,project,existing}=await fieldTargets(client,store.access,actor,target.projectId,target.sourceId??target.siteId,true);
  const {rows:registered}=await client.query<{remote_id:string;field_id:string}>(`SELECT remote_id,field_id FROM peer_source_global_fields
    WHERE provider=$1 AND origin=$2 AND remote_id=ANY($3)`,[tenant.provider,tenant.origin,fields.filter(f=>f.global).map(f=>f.id)]);
  const globalIds=new Map(registered.map(r=>[r.remote_id,r.field_id]));
  const {rows}=await client.query<CatalogRef & {name:string|null}>(`SELECT remote_id AS id,local_id AS local,baseline,d.name FROM peer_project_environment_refs r
    LEFT JOIN customfield_definitions d ON d.id=r.local_id WHERE r.kind='field' AND r.site_id=$1`,[target.siteId]);
  const refs=new Map(rows.map(r=>[r.id,r]));
  const prepared:CatalogRef[]=[],problems:{id:string;reason:string;values?:string[]}[]=[];
  const selected=target.mapping.fields??{};
  const skipped=Object.entries(selected).filter(([,v])=>v==='skip').map(([id])=>id);
  if (skipped.length) await client.query("DELETE FROM peer_project_environment_refs WHERE site_id=$1 AND kind='field' AND absence IS NULL AND remote_id=ANY($2)",[target.siteId,skipped]);
  const mapped=Object.values(selected).filter(v=>v!=='skip');
  if (new Set(mapped).size!==mapped.length) throw new ApiError(400,'INVALID_INPUT','Choose a different destination for each field');
  for (const field of fields) {
    const choice=Object.hasOwn(selected,field.id)?selected[field.id]:undefined;
    if (field.kind==='unknown' && !field.service && !field.unread) problems.push({id:'field:'+field.id,reason:'unsupported-field'});
    if (choice==='skip' || field.service==='estimate' && !choice) continue;
    const known=refs.get(field.id);
    if (known && !known.name && (!choice || choice===known.local)) {problems.push({id:field.id,reason:'conflict'});continue;}
    let local=choice??known?.local??existing[field.id];
    let owned=known && known.local===local?known.baseline.owned:Boolean(local && globalIds.get(field.id)===local);
    let name=known?.local===local && known?known.baseline.name:targets.find(t=>t.id===local)?.name??field.name;
    // The choice was checked when it was made, unless the source had not named the field yet.
    if (choice && choice!==known?.local && !targets.some(t=>t.id===choice && t.kind===fieldKind(field)) && choice!==existing[field.id]) {
      problems.push({id:'field:'+field.id,reason:'incompatible-field',values:[field.name]});
      continue;
    }
    if (!local) {
      if (!(field.global?global:project) || field.global && globalIds.has(field.id)) {problems.push({id:field.id,reason:'unmapped'});continue;}
      const created=await saveField(tx,actor,target,field,store);
      local=created.id;
      name=created.name;
      owned=true;
      if (field.global) await client.query(`INSERT INTO peer_source_global_fields(provider,origin,remote_id,field_id)
        VALUES($1,$2,$3,$4)`,[tenant.provider,tenant.origin,field.id,local]);
    }
    if (known && owned && field.name!==known.baseline.field.name) {
      if (!(field.global?global:project) || known.name!==known.baseline.name) {
        problems.push({id:field.id,reason:'conflict'});continue;
      }
      name=(await saveField(tx,actor,target,field,store,local)).name;
    }
    const baseline={owned,field,name,...known?.local===local && known.baseline.labels && {labels:known.baseline.labels}};
    if (!known || known.local!==local || canonicalJson(known.baseline)!==canonicalJson(baseline))
      prepared.push({id:field.id,local,baseline});
  }
  if (prepared.length) await client.query(`INSERT INTO peer_project_environment_refs(site_id,kind,remote_id,local_id,baseline)
    SELECT $1,'field',id,local,baseline FROM jsonb_to_recordset($2::jsonb) r(id text,local uuid,baseline jsonb)
    ON CONFLICT(site_id,kind,remote_id) DO UPDATE SET local_id=excluded.local_id,baseline=excluded.baseline`,[target.siteId,JSON.stringify(prepared)]);
  await reportProblems(tx,target.siteId,problems);
};

export const fieldWriter:EnvironmentWriter={catalog,issues:writeFieldValues};
