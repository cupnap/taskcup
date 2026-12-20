import type {Transaction} from '../../core';
import {otherReleaseActive,releaseName} from '../../core/cluster-heartbeat';
import type {SourceEnvironment} from './project-environment';
import {unreadContainers} from './project-environment-continuity';

// Missing: left out of the list once. Answered: left out, while an issue still brings its value, so the list is not complete.
// Hidden: closed by name or missing from two readings minutes apart. The rest follows once the closing is certain: withdrawn
// stays hidden, withdrawing loses the source's values first, kept is shown again with the values entered in Taskcup.
export type FieldAbsence='missing'|'answered'|'hidden'|'withdrawn'|'withdrawing'|'kept';
type Kind='field'|'sprint-field';
const confirmAfterMinutes=5;

type Absent={id:string;container:string|null;absence:FieldAbsence|null;confirmed:boolean;witnessed:boolean;postponed:boolean;stale:boolean};
// A replica of another release shows what this one hides, so nothing is hidden before the last of them is gone.
function nextAbsence({absence,confirmed,witnessed,postponed}:Absent,closed:boolean):FieldAbsence {
  if (absence && absence!=='missing' && absence!=='answered') return absence;
  if (closed && !postponed) return 'hidden';
  if (!closed && absence==='answered' && witnessed) return 'answered';
  return absence==='missing' && confirmed && !postponed?'hidden':'missing';
}

// Compares what was transferred with a full reading of the source list. Open: what left the list without being closed. Nothing
// new is known about a field whose part of the source could not be read, or whose readers the source does not tell. Read: this
// reading could have shown the field. Stale: it was closed, or had left the list, while another release worked with it, which
// empties such a field issue by issue. Missing since infinity remembers that, and the next reading confirms the closing.
export async function settleAbsences(tx:Transaction,siteId:string,kind:Kind,env:SourceEnvironment,skipped:string[]=[]) {
  const {fields=[],openFields=[]}=env,unread=unreadContainers(env);
  const unverified=new Set(fields.filter(field=>field.unverified).map(field=>field.id));
  const closed=new Set(fields.filter(field=>field.readable===false && !field.unverified).map(field=>field.id));
  const listed=fields.filter(field=>!closed.has(field.id) && !field.unverified && !field.awaited).map(field=>field.id);
  const {rows}=await tx.client.query<Absent>(`SELECT r.remote_id AS id,r.baseline#>>'{field,container}' AS container,r.absence,
      coalesce(r.missing_since='infinity' OR r.missing_since<=clock_timestamp()-$5*interval '1 minute',false) AS confirmed,
      ${otherReleaseActive('$6')} AS postponed,r.missing_since IS NOT DISTINCT FROM 'infinity' OR $2='field' AND r.absence IS NULL AND NOT EXISTS(
        SELECT FROM peer_project_passes p WHERE p.site_id=r.site_id AND (p.environment->'openFields'='"all"' OR p.environment->'openFields' ? r.remote_id
          OR EXISTS(SELECT FROM jsonb_array_elements(p.environment->'fields') entry WHERE entry->>'id'=r.remote_id
            AND ((entry->>'readable') IS DISTINCT FROM 'false' OR entry?'unverified')))) AS stale,
      EXISTS(SELECT FROM peer_sync_bindings b WHERE b.site_id=r.site_id AND b.remote_id=r.seen_on AND b.state<>'remote-unavailable') AS witnessed
    FROM peer_project_environment_refs r WHERE r.site_id=$1 AND r.kind=$2 AND r.remote_id<>ALL($3::text[])
      AND (r.absence IS NOT NULL OR r.remote_id<>ALL($4::text[]))`,[siteId,kind,listed,skipped,confirmAfterMinutes,releaseName()]);
  const open=(id:string)=>!closed.has(id) && (openFields==='all' || openFields.includes(id));
  const uncertain=({id,container}:Absent)=>unverified.has(id) || !closed.has(id) && unread(container??undefined);
  return {open:rows.filter(row=>open(row.id)),closed:[...closed],absent:rows.filter(row=>!open(row.id))
    .map(row=>({id:row.id,absence:row.absence,stale:row.stale || row.postponed,postponed:row.postponed,read:!unverified.has(row.id) && !unread(row.container??undefined),next:uncertain(row)?row.absence:nextAbsence(row,closed.has(row.id))}))};
}

export async function saveAbsences(tx:Transaction,siteId:string,kind:Kind,absent:Awaited<ReturnType<typeof settleAbsences>>['absent']) {
  await tx.client.query(`UPDATE peer_project_environment_refs SET absence=NULL,missing_since=NULL,seen_on=NULL,withdrawn_after=NULL
    WHERE site_id=$1 AND kind=$2 AND absence IS NOT NULL AND remote_id<>ALL($3::text[])`,[siteId,kind,absent.map(row=>row.id)]);
  const changed=absent.filter(row=>row.next!==row.absence);
  if (changed.length) await tx.client.query(`UPDATE peer_project_environment_refs r SET absence=x.next,seen_on=NULL,
      missing_since=CASE WHEN x.next='missing' AND x.stale THEN 'infinity' WHEN x.next IN ('missing','hidden') THEN clock_timestamp() ELSE r.missing_since END
    FROM jsonb_to_recordset($3::jsonb) x(id text,next text,stale boolean) WHERE r.site_id=$1 AND r.kind=$2 AND r.remote_id=x.id`,
  [siteId,kind,JSON.stringify(changed)]);
  // Another release empties a field missing from its list as it reads each issue, also one whose values issues still bring.
  const emptied=absent.filter(row=>row.postponed && (row.next==='missing' || row.next==='answered')).map(row=>row.id);
  if (emptied.length) await tx.client.query(`UPDATE peer_project_environment_refs SET missing_since='infinity'
    WHERE site_id=$1 AND kind=$2 AND remote_id=ANY($3::text[]) AND missing_since IS DISTINCT FROM 'infinity'`,[siteId,kind,emptied]);
}

// A field whose witness falls silent remembers that another release may have emptied it, before or right now.
export const silentSince=(release:string)=>`CASE WHEN missing_since='infinity' OR ${otherReleaseActive(release)} THEN 'infinity'::timestamptz ELSE clock_timestamp() END`;

// What returned into sight may have changed in the source meanwhile, also in issues it does not list as changed.
export const readAgain=(tx:Transaction,siteId:string)=>
  tx.client.query('UPDATE peer_project_passes SET next_snapshot_at=clock_timestamp() WHERE site_id=$1',[siteId]);
