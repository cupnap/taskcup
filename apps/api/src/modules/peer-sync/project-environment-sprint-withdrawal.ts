import type {Database,Transaction} from '../../core';
import {restoreSprintMemberships} from '../boards';
import type {SourceEnvironment,SourceField} from './project-environment';
import {readAgain,saveAbsences,settleAbsences} from './project-environment-absence';
import type {EnvironmentDestination} from './project-environment-write';
import {reportKept} from './project-reports';

type Baseline={field:Pick<SourceField,'id'|'name'|'container'>;sprints:string[]};

// Sprints have no field in Taskcup, so the source field they come from is remembered with the sprints it gave.
async function rememberSprintField(tx:Transaction,{siteId,projectId}:EnvironmentDestination) {
  const {rows:[row]}=await tx.client.query<Baseline & {known:Baseline|null}>(`SELECT jsonb_build_object('id',entry->'id','name',entry->'name','container',entry->'container') AS field,
      ARRAY(SELECT sprint->>'id' FROM jsonb_array_elements(p.environment->'sprints') sprint) AS sprints,r.baseline AS known
    FROM peer_project_passes p CROSS JOIN jsonb_array_elements(p.environment->'fields') entry
    LEFT JOIN peer_project_environment_refs r ON r.site_id=p.site_id AND r.kind='sprint-field' AND r.remote_id=entry->>'id'
    WHERE p.site_id=$1 AND entry->>'service'='sprint' AND (entry->>'readable') IS DISTINCT FROM 'false' LIMIT 1`,[siteId]);
  if (!row) return;
  const {known,field}=row,sprints=[...new Set([...known?.sprints??[],...row.sprints])];
  if (known && known.sprints.length===sprints.length && known.field.container===(field.container??null)) return;
  await tx.client.query(`INSERT INTO peer_project_environment_refs(site_id,kind,remote_id,local_id,baseline) VALUES($1,'sprint-field',$2,$3,$4)
    ON CONFLICT(site_id,kind,remote_id) DO UPDATE SET baseline=excluded.baseline`,[siteId,field.id,projectId,JSON.stringify({field,sprints})]);
}

export async function withdrawnSprintFields({pool}:Database,{siteId,writeback}:EnvironmentDestination) {
  if (writeback?.mode==='pairs') return;
  const {rows}=await pool.query<{id:string}>("SELECT remote_id AS id FROM peer_project_environment_refs WHERE site_id=$1 AND kind='sprint-field' AND absence='hidden'",[siteId]);
  return new Set(rows.map(row=>row.id));
}

const ofClosedField=`EXISTS(SELECT FROM peer_project_environment_refs f WHERE f.site_id=$1 AND f.kind='sprint-field'
  AND f.absence='hidden' AND f.baseline->'sprints' ? r.remote_id)`;
const broughtInto=(sprint:string)=>`EXISTS(SELECT FROM peer_sync_bindings b JOIN peer_project_environment_values v ON v.binding_id=b.id AND v.kind='sprint'
  WHERE b.issue_id=i.id AND b.site_id=$1 AND v.baseline=to_jsonb(${sprint}))`;

// A hidden sprint keeps its issues and is taken for a deleted one until its field returns. One deleted here stays deleted, and
// its name leaves the history as well. A sprint somebody changed here, or planned an issue into, stays without the issues the
// source put into it, and the report names it.
async function hideSprints(tx:Transaction,{siteId,projectId}:EnvironmentDestination) {
  const {client}=tx;
  const {rows}=await client.query<{id:string;local:string;name:string;kept:boolean}>(`SELECT r.remote_id AS id,s.id AS local,s.name,
      s.name IS DISTINCT FROM r.baseline->>'name' OR s.goal IS DISTINCT FROM r.baseline->>'goal' OR s.status::text IS DISTINCT FROM r.baseline->>'status'
        OR s.start_date::text IS DISTINCT FROM r.baseline->>'start' OR s.end_date::text IS DISTINCT FROM r.baseline->>'end'
        OR EXISTS(SELECT FROM issues i WHERE i.board_sprint_id=s.id AND NOT ${broughtInto('s.id')}) AS kept
    FROM peer_project_environment_refs r JOIN board_sprints s ON s.id=r.local_id AND s.deleted_at IS NULL
    WHERE r.site_id=$1 AND r.kind='sprint' AND ${ofClosedField} ORDER BY s.id FOR UPDATE OF s`,[siteId]);
  const kept=rows.filter(row=>row.kept),hidden=rows.filter(row=>!row.kept);
  if (hidden.length) {
    await client.query('UPDATE board_sprints SET deleted_at=clock_timestamp() WHERE id=ANY($1::uuid[])',[hidden.map(row=>row.local)]);
    await client.query("UPDATE peer_project_environment_refs SET absence='hidden' WHERE site_id=$1 AND kind='sprint' AND remote_id=ANY($2)",[siteId,hidden.map(row=>row.id)]);
  }
  await client.query(`UPDATE board_sprints s SET withdrawn=true FROM peer_project_environment_refs r WHERE r.site_id=$1 AND r.kind='sprint'
    AND r.local_id=s.id AND s.deleted_at IS NOT NULL AND NOT s.withdrawn AND ${ofClosedField}`,[siteId]);
  if (kept.length) {
    const {rows:brought}=await client.query<{id:string}>(`SELECT i.id FROM issues i WHERE i.board_sprint_id=ANY($2::uuid[]) AND i.project_id=$3
      AND ${broughtInto('i.board_sprint_id')} ORDER BY i.id FOR UPDATE`,[siteId,kept.map(row=>row.local),projectId]);
    const issues=brought.map(row=>row.id);
    await restoreSprintMemberships(tx,projectId,issues.map(id=>({id,next:null})));
    await client.query(`UPDATE peer_project_environment_values v SET baseline='null' FROM peer_sync_bindings b WHERE b.site_id=$1 AND b.id=v.binding_id
      AND v.kind='sprint' AND b.issue_id=ANY($2::uuid[])`,[siteId,issues]);
  }
  await reportKept(tx,siteId,'sprint:',kept);
}

async function showSprints(tx:Transaction,siteId:string) {
  const {rowCount}=await tx.client.query(`WITH returned AS (UPDATE peer_project_environment_refs r SET absence=NULL
      WHERE r.site_id=$1 AND r.kind='sprint' AND r.absence='hidden' AND NOT ${ofClosedField} RETURNING r.local_id)
    UPDATE board_sprints s SET withdrawn=false,deleted_at=CASE WHEN s.id NOT IN (SELECT local_id FROM returned) THEN s.deleted_at END
    FROM peer_project_environment_refs r WHERE r.site_id=$1 AND r.kind='sprint' AND r.local_id=s.id AND s.withdrawn AND NOT ${ofClosedField}`,[siteId]);
  if (rowCount) await readAgain(tx,siteId);
}

// The sprints of a source field are closed by the rule of any other field. Returns the fields to report.
export async function settleSprintField(tx:Transaction,target:EnvironmentDestination,env:SourceEnvironment) {
  await rememberSprintField(tx,target);
  const {closed,absent}=await settleAbsences(tx,target.siteId,'sprint-field',env);
  await saveAbsences(tx,target.siteId,'sprint-field',absent);
  await hideSprints(tx,target);
  await showSprints(tx,target.siteId);
  return absent.filter(row=>!closed.includes(row.id));
}
