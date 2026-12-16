import {randomUUID} from 'node:crypto';
import {canonicalJson} from '@taskcup/shared';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import type {Transaction} from '../../core';
import {lockVersionCatalogue,lockVersionOperation,requireIdleVersions} from '../releases';
import type {SourceComponent,SourceVersion} from './project-environment';
import type {EnvironmentDestination,EnvironmentWriter} from './project-environment-write';
import {writeReleaseAssignments} from './project-environment-releases-assignments';
import {reportProblems} from './project-reports';

type Kind='versions'|'components';
type Entry={name:string;description:string;archived:boolean;released?:boolean;startDate?:string|null;releaseDate?:string|null};
type Reference={remote:string;local:string;baseline:Entry};
type Change={id:string;remote:string;value:Entry};

function entry(input:SourceVersion|SourceComponent):Entry {
  return {name:input.name,description:input.description??'',archived:input.archived??false,
    ...'released' in input&&{released:input.released,startDate:input.startDate??null,releaseDate:input.releaseDate??null}};
}

async function applyCatalogue(tx:Transaction,target:EnvironmentDestination,kind:Kind,changes:Change[]) {
  if (!changes.length) return;
  const data=JSON.stringify(changes.map(({id,value})=>({id,...value})));
  if (kind==='versions') {
    await tx.client.query(`WITH changed AS (SELECT * FROM jsonb_to_recordset($2::jsonb) d(id uuid,name text,description text,
        archived bool,released bool,"startDate" date,"releaseDate" date)),
      existing AS (UPDATE release_versions v SET name=d.name,description=d.description,archived=d.archived,released=d.released,
        start_date=d."startDate",release_date=d."releaseDate" FROM changed d WHERE v.project_id=$1 AND v.id=d.id RETURNING v.id)
      INSERT INTO release_versions(id,project_id,name,description,archived,released,start_date,release_date,position)
      SELECT id,$1,name,description,archived,released,"startDate","releaseDate",
        (SELECT coalesce(max(position),0) FROM release_versions WHERE project_id=$1)+row_number() OVER ()
      FROM changed WHERE id NOT IN (SELECT id FROM existing)`,[target.projectId,data]);
  } else {
    await tx.client.query(`INSERT INTO project_components(id,project_id,name,description,archived)
      SELECT id,$1,name,description,archived FROM jsonb_to_recordset($2::jsonb) d(id uuid,name text,description text,archived boolean)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,archived=excluded.archived`,[target.projectId,data]);
  }
  await tx.client.query(`INSERT INTO peer_project_environment_refs(site_id,kind,remote_id,local_id,baseline)
    SELECT $1,$2,remote,id,value FROM jsonb_to_recordset($3::jsonb) d(remote text,id uuid,value jsonb)
    ON CONFLICT(site_id,kind,remote_id) DO UPDATE SET baseline=excluded.baseline`,[target.siteId,kind,JSON.stringify(changes)]);
}

async function syncCatalogue(tx:Transaction,target:EnvironmentDestination,kind:Kind,entries:(SourceVersion|SourceComponent)[]) {
  const versions=kind==='versions';
  const table=versions?'release_versions':'project_components';
  if (versions) await lockVersionCatalogue(tx.client,target.projectId);
  else {
    await lockIssueConfiguration(tx.client);
    await lockProjectIssueConfiguration(tx.client,target.projectId,'write');
  }
  const {rows:references}=await tx.client.query<Reference>(`SELECT remote_id AS remote,local_id AS local,baseline
    FROM peer_project_environment_refs WHERE site_id=$1 AND kind=$2`,[target.siteId,kind]);
  const {rows:existing}=await tx.client.query<Entry & {id:string}>(`SELECT id,name,description,archived${versions?
    ',released,start_date::text AS "startDate",release_date::text AS "releaseDate"':''} FROM ${table} WHERE project_id=$1 ORDER BY id`,[target.projectId]);
  const refs=new Map(references.map(ref=>[ref.remote,ref]));
  const local=new Map(existing.map(({id,...value})=>[id,value]));
  const names=new Map(existing.map(({name,id})=>[name.toLowerCase(),id]));
  const source=new Map(entries.map(item=>[item.id,entry(item)]));
  // Retire missing catalogue entries so old issue memberships and historical names remain readable.
  for (const ref of references) if (!source.has(ref.remote)) source.set(ref.remote,{...ref.baseline,archived:true});
  const changes:Change[]=[],problems:{id:string;reason:string}[]=[];
  for (const [remote,value] of source) {
    const ref=refs.get(remote),id=ref?.local??randomUUID(),current=local.get(id),name=value.name.toLowerCase();
    if (ref && (!current || canonicalJson(current)!==canonicalJson(ref.baseline)) || names.has(name) && names.get(name)!==id) {
      problems.push({id:kind+':'+remote,reason:'conflict'});continue;
    }
    if (current && canonicalJson(current)===canonicalJson(value)) continue;
    if (!value.name.trim() || Array.from(value.name).length>120 || value.startDate && value.releaseDate && value.startDate>value.releaseDate) {
      problems.push({id:kind+':'+remote,reason:'unmapped'});continue;
    }
    names.set(name,id);
    changes.push({id,remote,value});
  }
  const updated=changes.map(change=>change.id).filter(id=>local.has(id)).sort();
  if (versions && updated.length) {
    for (const id of updated) await lockVersionOperation(tx.client,id);
    await requireIdleVersions(tx.client,updated);
    // Administrative state changes use the per-version lock without taking the catalogue lock.
    // Retry a fresh read when a local editor committed while these locks were being acquired.
    const {rows:locked}=await tx.client.query<Entry & {id:string}>(`SELECT id,name,description,archived,released,
      start_date::text AS "startDate",release_date::text AS "releaseDate" FROM release_versions WHERE id=ANY($1)`,[updated]);
    if (locked.length!==updated.length || locked.some(({id,...value})=>canonicalJson(value)!==canonicalJson(local.get(id))))
      throw Error('Version catalogue changed during import');
  }
  if (!versions && updated.length && (await tx.client.query(`SELECT FROM component_transfers WHERE state<>'completed'
    AND (source_id=ANY($1) OR target_id=ANY($1)) LIMIT 1`,[updated])).rowCount) throw Error('Component transfer in progress');
  await applyCatalogue(tx,target,kind,changes);
  await reportProblems(tx,target.siteId,problems);
}

export const releaseWriter:EnvironmentWriter={
  async catalog(tx,actor,target,env,store) {
    for (const kind of ['components','versions'] as const) {
      const entries=env[kind];
      if (!entries) continue;
      await store.access.requireProject(actor,kind==='components'?'components.manage':'releases.manage',target.projectId,tx.client,undefined,'write');
      await syncCatalogue(tx,target,kind,entries);
    }
  },
  issues:writeReleaseAssignments,
};
