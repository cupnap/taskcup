import type {Transaction} from '../../core';
import type {SourceCheckpoint,SourceIssuePage} from './project-source';

export type ProjectScanCheckpoint=SourceCheckpoint & {snapshotPage?:number};

export async function saveSnapshotPage(tx:Transaction,siteId:string,page:number,items:SourceIssuePage['items'],complete:boolean) {
  const members=[...new Set(items.map(item=>item.id))].sort();
  await tx.client.query(`INSERT INTO peer_project_snapshot_pages(site_id,page,members) SELECT $1,$2,$3
    WHERE NOT EXISTS(SELECT FROM peer_project_snapshot_pages WHERE site_id=$1 AND page=$2 AND members=$3)
    ON CONFLICT(site_id,page) DO UPDATE SET members=excluded.members
    WHERE peer_project_snapshot_pages.members IS DISTINCT FROM excluded.members`,[siteId,page,members]);
  if (complete) await tx.client.query('DELETE FROM peer_project_snapshot_pages WHERE site_id=$1 AND page>$2',[siteId,page]);
}

export const snapshotMembers=`SELECT unnest(members) AS remote_id FROM peer_project_snapshot_pages WHERE site_id=$1`;

export function projectCheckpoint(snapshotPage:number|undefined,page:SourceIssuePage):ProjectScanCheckpoint {
  return {page:page.next,watermark:page.watermark,...snapshotPage!==undefined && page.next!==null && {snapshotPage:snapshotPage+1}};
}
