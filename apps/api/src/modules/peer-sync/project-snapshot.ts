import type {Transaction} from '../../core';
import type {SourceCheckpoint,SourceIssuePage,SourceItem} from './project-source';

// What the stored page of changes still needs: the catalogue, compared with the one it was written with, since the changes after `since`,
// and a look at the comments of its issues. `fields` is the JSON text of the field values that wait for the catalogue,
// `definitions` of what the page says about itself, for what that catalogue lacks.
export type UnsettledChanges={issues:string[];since?:string|null;fields?:string;definitions?:string};
// `refreshed` marks changes read again with a catalogue that has just been read.
// `details` says that this release has kept the details up to here, or which kinds one whole snapshot still reads again.
// Without it the pass was last advanced by a release that could miss some of them.
export type ProjectScanCheckpoint=SourceCheckpoint & {snapshotPage?:number;unsettled?:UnsettledChanges;refreshed?:true;
  details?:'complete'|readonly SourceItem['kind'][]};

export const snapshotStart=({details}:ProjectScanCheckpoint):ProjectScanCheckpoint=>
  ({page:null,watermark:null,...details && {details}});

export async function saveSnapshotPage(tx:Transaction,siteId:string,page:number,items:SourceIssuePage['items'],complete:boolean) {
  const members=[...new Set(items.map(item=>item.id))].sort();
  await tx.client.query(`INSERT INTO peer_project_snapshot_pages(site_id,page,members) SELECT $1,$2,$3
    WHERE NOT EXISTS(SELECT FROM peer_project_snapshot_pages WHERE site_id=$1 AND page=$2 AND members=$3)
    ON CONFLICT(site_id,page) DO UPDATE SET members=excluded.members
    WHERE peer_project_snapshot_pages.members IS DISTINCT FROM excluded.members`,[siteId,page,members]);
  if (complete) await tx.client.query('DELETE FROM peer_project_snapshot_pages WHERE site_id=$1 AND page>$2',[siteId,page]);
}

export const snapshotMembers=`SELECT unnest(members) AS remote_id FROM peer_project_snapshot_pages WHERE site_id=$1`;

export function projectCheckpoint(snapshotPage:number|undefined,page:SourceIssuePage,details:ProjectScanCheckpoint['details'],
  unsettled?:UnsettledChanges):ProjectScanCheckpoint {
  return {page:page.next,watermark:page.watermark,...details && {details},...unsettled && {unsettled},
    ...snapshotPage!==undefined && page.next!==null && {snapshotPage:snapshotPage+1}};
}
