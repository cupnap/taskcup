import type {Database,Transaction} from '../../core';
import {releaseName} from '../../core/cluster-heartbeat';
import {withdrawProjectFields} from '../customfields';
import type {EnvironmentIssue,SourceEnvironment,SourceField,SourceFieldValue} from './project-environment';
import {readAgain,saveAbsences,settleAbsences,silentSince,type FieldAbsence} from './project-environment-absence';
import {withdrawPortion} from './project-environment-field-withdrawal';
import {settleSprintField} from './project-environment-sprint-withdrawal';
import type {EnvironmentDestination} from './project-environment-write';
import type {ProjectWrite} from './project-events';
import {reportKept,reportProblems} from './project-reports';

const withdrawAfterHours=24;
const defined='EXISTS(SELECT FROM customfield_definitions d WHERE d.id=r.local_id)';
const reasonOf=(absence:FieldAbsence|null)=>absence==='answered'?'partial-list':absence && absence!=='missing'?'unlisted-field':undefined;

const filled=(value:SourceFieldValue|undefined)=>value!==undefined && value!==null && value!=='' && !(Array.isArray(value) && !value.length);
export const bringsField=({issue}:Pick<EnvironmentIssue,'issue'>,id:string)=>filled(issue.environment?.fields?.[id]);

// Issues are read with the fields that left the list: an issue that still brings one shows that the list is not complete.
// Unsettled: the next full reading of the list has something to decide about a field that is not in it, or is closed there.
export async function awaitedFields(db:Database,target:EnvironmentDestination,{fields=[],openFields=[]}:SourceEnvironment) {
  if (target.writeback?.mode==='pairs' || openFields==='all') return {fields:[],unsettled:false};
  const {rows}=await db.pool.query<{id:string;kind:string;field:SourceField;absence:FieldAbsence|null}>(`SELECT remote_id AS id,kind,baseline->'field' AS field,absence
    FROM peer_project_environment_refs WHERE site_id=$1 AND kind IN ('field','sprint-field')`,[target.siteId]);
  const listed=new Set([...fields.map(field=>field.id),...openFields]);
  const shown=new Set([...fields.filter(field=>field.readable!==false || field.unverified).map(field=>field.id),...openFields]);
  return {fields:rows.filter(({kind,id})=>kind==='field' && !listed.has(id)).map(row=>row.field),
    unsettled:rows.some(({id,kind,absence})=>absence==='missing' || absence==='hidden' || absence==='withdrawing' ||
      kind==='field' && absence===null && !shown.has(id) && target.mapping.fields?.[id]!=='skip')};
}

// One record decides whether a field is in sight, so closing and opening take effect everywhere at once and lose nothing.
async function showWithdrawals(tx:Transaction,{siteId,projectId}:EnvironmentDestination) {
  const {rows}=await tx.client.query<{id:string;local:string;name:string;owned:boolean;absence:FieldAbsence|null}>(`SELECT remote_id AS id,local_id AS local,
      baseline#>>'{field,name}' AS name,(baseline->>'owned')::boolean AS owned,absence FROM peer_project_environment_refs
    WHERE site_id=$1 AND kind='field'`,[siteId]);
  const hidden=(absence:FieldAbsence|null)=>absence===null || absence==='missing' || absence==='answered'?null:absence!=='kept';
  if (await withdrawProjectFields(tx,projectId,rows.map(({local,absence})=>({id:local,hidden:hidden(absence)})))) await readAgain(tx,siteId);
  await reportKept(tx,siteId,'field:',rows.filter(row=>row.absence==='kept' && row.owned));
}

// Taking values away cannot be undone, so it waits until the source closed the field by name or left it out for a day, and
// happens only where the field has to be shown again for the values entered in Taskcup. One deleted here is never shown again.
async function startWithdrawals(tx:Transaction,{siteId,projectId}:EnvironmentDestination,read:string[],closed:string[]) {
  await tx.client.query(`UPDATE peer_project_environment_refs r SET withdrawn_after='',absence=CASE WHEN ${defined} AND (NOT (r.baseline->>'owned')::boolean
      OR EXISTS(SELECT FROM customfield_values v JOIN issues i ON i.id=v.issue_id WHERE v.field_id=r.local_id AND i.project_id=$2
        AND NOT EXISTS(SELECT FROM peer_sync_bindings b JOIN peer_project_environment_values s ON s.binding_id=b.id AND s.kind='fields'
          WHERE b.issue_id=i.id AND b.site_id=$1 AND s.baseline->r.local_id::text=v.value))) THEN 'withdrawing' ELSE 'withdrawn' END
    WHERE r.site_id=$1 AND r.kind='field' AND (r.absence='withdrawing' AND NOT ${defined} OR r.absence='hidden' AND r.remote_id=ANY($5::text[])
      AND (r.remote_id=ANY($3::text[]) OR r.missing_since<=clock_timestamp()-$4*interval '1 hour'))`,[siteId,projectId,closed,withdrawAfterHours,read]);
}

// Nobody can tell which issues another release emptied, and which were empty in the source.
async function noteStaleFields(tx:Transaction,siteId:string,fields:string[]) {
  if (fields.length) await tx.client.query(`INSERT INTO customfield_unknown_values(issue_id,field_id) SELECT b.issue_id,r.local_id FROM peer_project_environment_refs r
      JOIN customfield_definitions d ON d.id=r.local_id JOIN peer_sync_bindings b ON b.site_id=r.site_id
    WHERE r.site_id=$1 AND r.kind='field' AND r.remote_id=ANY($2) AND NOT EXISTS(SELECT FROM customfield_values v WHERE v.issue_id=b.issue_id AND v.field_id=r.local_id)
    ON CONFLICT DO NOTHING`,[siteId,fields]);
}

// Every full reading of the source list comes through here. A field that left it may have been deleted or closed, and most
// sources do not tell which, so it is hidden unless the source says that the field was not closed.
export async function settleUnlistedFields(tx:ProjectWrite,target:EnvironmentDestination,env:SourceEnvironment) {
  if (env.partial || target.sameList) return;
  const skipped=Object.entries(target.mapping.fields??{}).filter(([,choice])=>choice==='skip').map(([id])=>id);
  // Pair synchronization withdraws values issue by issue, as each one is read again.
  const pairs=target.writeback?.mode==='pairs';
  const {open,closed,absent}=await settleAbsences(tx,target.siteId,'field',env,skipped);
  const sprints:typeof absent=[],read=absent.filter(row=>row.read).map(row=>row.id);
  if (!pairs) {
    await saveAbsences(tx,target.siteId,'field',absent);
    await noteStaleFields(tx,target.siteId,absent.filter(row=>row.stale && row.next==='hidden' && row.absence!=='hidden').map(row=>row.id));
    await startWithdrawals(tx,target,read,closed);
    await showWithdrawals(tx,target);
    if (await withdrawPortion(tx,target,read)) await showWithdrawals(tx,target);
    sprints.push(...await settleSprintField(tx,target,env));
  }
  const gone=[...absent,...sprints].flatMap(({id,next})=>{const reason=reasonOf(pairs && next?'hidden':next);return reason?[{id:'field:'+id,reason}]:[];});
  const reports=[...open.map(({id})=>({id:'field:'+id,reason:'kept-field'})),...gone];
  await tx.client.query(`DELETE FROM peer_project_reports r WHERE site_id=$1 AND reason IN ('kept-field','unlisted-field','partial-list')
    AND NOT EXISTS(SELECT FROM jsonb_to_recordset($2::jsonb) x(id text,reason text) WHERE x.id=r.remote_id AND x.reason=r.reason)`,
  [target.siteId,JSON.stringify(reports)]);
  await reportProblems(tx,target.siteId,reports);
}

// An issue that brings the value of an unlisted field is its witness until that same issue comes without it: a value missing
// from another issue may simply be empty there. A field with a witness is not closed, whatever was decided before.
export async function noteFieldAnswers(tx:Transaction,target:EnvironmentDestination,rows:readonly Pick<EnvironmentIssue,'issue'>[]) {
  const {siteId}=target;
  if (target.writeback?.mode==='pairs' || !rows.some(row=>row.issue.environment?.fields)) return;
  const {rows:awaited}=await tx.client.query<{id:string;absence:FieldAbsence|null;witness:string|null}>(`SELECT r.remote_id AS id,r.absence,r.seen_on AS witness
    FROM peer_project_environment_refs r JOIN peer_project_passes p USING(site_id) WHERE r.site_id=$1 AND r.kind='field'
      AND NOT coalesce(p.environment->'fields','[]') @> jsonb_build_array(jsonb_build_object('id',r.remote_id))
      AND NOT coalesce(p.environment->'openFields','[]') @> to_jsonb(r.remote_id) AND p.environment->'openFields' IS DISTINCT FROM '"all"'`,[siteId]);
  const read=new Set(rows.map(row=>row.issue.id)),answered:{id:string;witness:string}[]=[],silent:string[]=[];
  for (const {id,absence,witness} of awaited) {
    const lost=witness!==null && read.has(witness) && !rows.some(row=>row.issue.id===witness && bringsField(row,id));
    if (absence==='answered' && !lost) continue;
    const found=rows.find(row=>bringsField(row,id));
    if (found) answered.push({id,witness:found.issue.id});
    else if (lost) silent.push(id);
  }
  if (answered.length) {
    await tx.client.query(`UPDATE peer_project_environment_refs r SET absence='answered',seen_on=x.witness,withdrawn_after=NULL
      FROM jsonb_to_recordset($2::jsonb) x(id text,witness text) WHERE r.site_id=$1 AND r.kind='field' AND r.remote_id=x.id`,[siteId,JSON.stringify(answered)]);
    const ids=answered.map(({id})=>'field:'+id);
    await tx.client.query("DELETE FROM peer_project_reports WHERE site_id=$1 AND reason='unlisted-field' AND remote_id=ANY($2)",[siteId,ids]);
    await reportProblems(tx,siteId,ids.map(id=>({id,reason:'partial-list'})));
    await showWithdrawals(tx,target);
  }
  if (silent.length) {
    await tx.client.query(`UPDATE peer_project_environment_refs SET absence='missing',seen_on=NULL,missing_since=${silentSince('$3')}
      WHERE site_id=$1 AND kind='field' AND remote_id=ANY($2)`,[siteId,silent,releaseName()]);
    await tx.client.query("DELETE FROM peer_project_reports WHERE site_id=$1 AND reason='partial-list' AND remote_id=ANY($2)",
      [siteId,silent.map(id=>'field:'+id)]);
  }
}
