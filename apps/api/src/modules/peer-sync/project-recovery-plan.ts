import type {Database,Transaction} from '../../core';
import {otherReleaseActive,releaseName} from '../../core/cluster-heartbeat';
import {everyKind,recoverIssues,type DetailRecovery} from './project-detail-queue';
import {projectLocalHash} from './project-direction';
import type {ProjectScanCheckpoint} from './project-snapshot';
import {revisedDetails} from './providers/revised-details';

// 1.3.0 left out details of passes that write to their source. It kept no record of the switch itself, only of the writes.
const wroteBack=`(p.wrote_back OR p.direction='both'
  OR EXISTS(SELECT FROM peer_project_reports r WHERE r.site_id=p.site_id AND r.reason IN ('write-denied','writeback-failed'))
  OR EXISTS(SELECT FROM peer_sync_bindings w WHERE w.site_id=p.site_id AND w.baseline ?| ARRAY['pending','written']))`;

// From a source read one way 1.3.0 passed over new kinds of details on issues edited or closed in Taskcup. It left each in
// conflict until a later reading brought them, unless the issue was gone from the source since.
const passedOver=`b.remote_id IS NOT NULL AND (b.state='field-conflict' OR b.state='remote-unavailable'
  AND EXISTS(SELECT FROM peer_project_issue_versions v JOIN issues i ON i.id=b.issue_id WHERE v.binding_id=b.id AND v.local_hash<>${projectLocalHash}))`;

// Whether details of a pass that no release after 1.3.0 has kept up may be missing. Pairs read their details themselves.
export const detailsMayMiss=`(p.checkpoint->>'details' IS DISTINCT FROM 'complete' AND s.provider NOT LIKE 'jira-%'
  AND (s.provider IN (${[...revisedDetails.keys()].map(provider=>"'"+provider+"'").join(',')}) OR ${wroteBack}
    OR EXISTS(SELECT FROM peer_sync_bindings b WHERE b.site_id=p.site_id AND ${passedOver})))`;

// What the next snapshot reads again, unless the checkpoint already says it. A replica of the previous release drops the
// answer with every poll, so the reading waits until the last of them is gone, and then takes place once.
export async function planRecovery(db:Database,pass:{siteId:string;phase:string;recovery?:DetailRecovery|null;checkpoint:ProjectScanCheckpoint}) {
  const {details,page}=pass.checkpoint;
  if (!pass.recovery || details || pass.phase==='snapshot' && page!==null) return undefined;
  const {rows:[row]}=await db.pool.query<{wrote:boolean|null}>(`SELECT CASE WHEN ${otherReleaseActive('$2')} THEN NULL ELSE ${wroteBack} END AS wrote
    FROM peer_project_passes p WHERE p.site_id=$1`,[pass.siteId,releaseName()]);
  if (!row || row.wrote===null) return undefined;
  const kinds=row.wrote?everyKind:revisedDetails.get(pass.recovery.provider);
  return kinds??'complete' as const;
}

export async function beginRecovery(tx:Transaction,siteId:string,details:NonNullable<ProjectScanCheckpoint['details']>) {
  if (details!==everyKind) await recoverIssues(tx,siteId,passedOver);
  await tx.client.query(`UPDATE peer_project_passes SET checkpoint=checkpoint||jsonb_build_object('details',$2::jsonb),
    ready_at=clock_timestamp(),lease=NULL,lease_until=NULL WHERE site_id=$1`,[siteId,JSON.stringify(details)]);
}
