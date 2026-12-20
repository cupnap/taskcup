import type {Transaction} from '../../core';
import type {SourceIssue,SourceItem} from './project-source';

export type DetailRecovery={source:string;provider:string;generation:number;betweenPolls:boolean};
export type DetailInventory={binding:string;kinds:string[]};

const counters={comment:'comments',worklog:'worklogs',attachment:'attachments'} as const;
export const everyKind=Object.keys(counters) as readonly SourceItem['kind'][];
// A source that cannot count a kind says there is one, so the kind is asked for once.
export const detailKinds=(issue:Extract<SourceIssue,{availability:'available'}>)=>everyKind.filter(kind=>issue[counters[kind]]>0);

// Existing receipts need a visibility check even when the new count is zero.
export const queuedKinds=(binding:string,kinds:string)=>`CROSS JOIN LATERAL (
  SELECT unnest(${kinds}) AS kind UNION
  SELECT r.kind FROM peer_sync_items r WHERE r.binding_id=${binding} AND r.origin='remote' GROUP BY r.kind UNION
  SELECT 'attachment' FROM peer_project_web_links w WHERE w.binding_id=${binding}) k`;

// A partially read page may have missed edits before its cursor. Coalesce revisions
// until the last page, even on an issue that changes faster than it can be read.
export const onDetailConflict=(mode?:string)=>mode==='source'?
  `ON CONFLICT(binding_id,kind) DO UPDATE SET reread=true WHERE NOT peer_project_detail_pages.reread
    AND (peer_project_detail_pages.cursor IS NOT NULL OR peer_project_detail_pages.withdrawing)`:'ON CONFLICT DO NOTHING';

// Links of an issue are withdrawn by a reading of its files, not by a look at the files that are gone.
const linked='EXISTS(SELECT FROM peer_project_web_links w WHERE w.binding_id=d.binding)';

const restartPage=`ON CONFLICT(binding_id,kind) DO UPDATE SET withdrawing=excluded.withdrawing,reading_id=excluded.reading_id,cursor=NULL,
  reread=false,tried='{}',passed=0,landmark=NULL`;

// The snapshot reads everything anew, so a page left waiting by an earlier reading starts over as well: the source may
// have changed before its cursor while the previous release was in charge. Its turn after a failure stays.
export async function recoverDetails(tx:Transaction,site:string,inventory:DetailInventory[],kinds:readonly string[]) {
  if (!inventory.length) return;
  await tx.client.query(`INSERT INTO peer_project_recovery_pages(site_id,binding_id,kind,withdrawing)
    SELECT DISTINCT ON (d.binding,k.kind) $1::uuid,d.binding,k.kind,NOT (k.kind=ANY(d.kinds) OR k.kind='attachment' AND ${linked}) FROM jsonb_to_recordset($2::jsonb) d(binding uuid,kinds text[])
    ${queuedKinds('d.binding','d.kinds')} WHERE k.kind=ANY($3)
    ${restartPage}`,[site,JSON.stringify(inventory),kinds]);
}

// Each of these issues is read without a snapshot of the project around it. What 1.3.0 saw of their counts was not kept,
// so the source is asked for the issue first, and then only for the kinds the issue has.
export async function recoverIssues(tx:Transaction,site:string,due:string) {
  await tx.client.query(`INSERT INTO peer_project_recovery_pages(site_id,binding_id,kind)
    SELECT b.site_id,b.id,'issue' FROM peer_sync_bindings b WHERE b.site_id=$1 AND ${due} ${restartPage}`,[site]);
}

// A page (d) whose own turn has come, unless all downloads of the pass or all details of the kind wait.
export const dueRecovery=`d.retry_at<=statement_timestamp()
  AND NOT (d.kind='attachment' AND EXISTS(SELECT FROM peer_project_passes w WHERE w.site_id=d.site_id AND w.storage_retry_at>statement_timestamp()))
  AND NOT EXISTS(SELECT FROM peer_project_refused_details r WHERE r.site_id=d.site_id AND r.kind=d.kind AND r.retry_at>statement_timestamp())`;

// Only a completed delta (or a full rescan on snapshot-only sources) opens a
// background window. Never restart a page sequence to make room for recovery.
export async function beginRecoveryWindow(tx:Transaction,site:string) {
  const opened=await tx.client.query(`UPDATE peer_project_passes SET recovery_until=clock_timestamp()+interval '30 seconds'
    WHERE site_id=$1 AND EXISTS(SELECT FROM peer_project_recovery_pages d WHERE d.site_id=$1 AND ${dueRecovery})`,[site]);
  return Boolean(opened.rowCount);
}

export async function endRecoveryWindow(tx:Transaction,site:string) {
  await tx.client.query(`UPDATE peer_project_passes SET recovery_until=NULL,ready_at=least(next_audience_at,coalesce(recovery_until,clock_timestamp()),
      (SELECT min(ready_at) FROM peer_project_issue_retries WHERE site_id=$1 AND ready)),
    lease=NULL,lease_until=NULL WHERE site_id=$1`,[site]);
}

// A page that answers after failures, like a new token or connection, shows that the source is back.
// Clearing the counters keeps a page that still fails from being woken by every later success. Only a new token or
// connection can lift a refusal, so a success elsewhere leaves the refused pages their day.
export async function wakeRecovery(client:Transaction['client'],source:string,connected=false) {
  if (connected) await client.query(`DELETE FROM peer_project_refused_details
    WHERE site_id IN (SELECT site_id FROM peer_project_passes WHERE source_site_id=$1)`,[source]);
  await client.query(`UPDATE peer_project_recovery_pages d SET attempts=0,retry_at=clock_timestamp() FROM (
      SELECT binding_id,kind FROM peer_project_recovery_pages WHERE attempts>0 AND ($2 OR NOT refused) AND site_id IN
        (SELECT site_id FROM peer_project_passes WHERE source_site_id=$1) FOR UPDATE SKIP LOCKED) due
    WHERE d.binding_id=due.binding_id AND d.kind=due.kind`,[source,connected]);
}

export async function throttleRecovery(tx:Transaction,site:string,wait:number) {
  await endRecoveryWindow(tx,site);
  // All passes on this connection respect Retry-After, including a manual wake.
  // Reserve the first poll after that deadline for ordinary work.
  await tx.client.query(`INSERT INTO peer_project_source_cooldowns(source_site_id,retry_at)
    SELECT source_site_id,clock_timestamp()+$2*interval '1 millisecond' FROM peer_project_passes WHERE site_id=$1
    ON CONFLICT(source_site_id)
    DO UPDATE SET retry_at=greatest(peer_project_source_cooldowns.retry_at,excluded.retry_at)`,[site,wait]);
  await tx.client.query(`UPDATE peer_project_passes SET lease=NULL,lease_until=NULL,
    ready_at=clock_timestamp()+$2*interval '1 millisecond' WHERE site_id=$1`,[site,wait]);
}
