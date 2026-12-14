import {z} from 'zod';
import type {IssueConnection} from '../issues';

export const itemVersionsSchema=z.object({comment:z.string().max(64),attachment:z.string().max(64),worklog:z.string().max(64).optional()});
export type ItemVersions=z.infer<typeof itemVersionsSchema>;
export type ItemCursors=Partial<Record<keyof ItemVersions,{local:string;remote:string;configuration:number;checkedAt:number}>>;

export async function itemVersions(client:IssueConnection,issueId:string):Promise<ItemVersions> {
  const {rows:[result]}=await client.query<ItemVersions>(`
    SELECT coalesce((SELECT max(created_at)::text FROM (
      (SELECT a.created_at FROM query_comment_activity a
       WHERE a.issue_id=$1 AND (a.moderated_public_withdrawal OR (
         NOT EXISTS (SELECT FROM comment_activity_audiences s WHERE s.comment_id=a.comment_id AND s.kind=a.kind)
         AND (a.kind='deleted' OR EXISTS (
           SELECT FROM issue_comments c WHERE c.id=a.comment_id AND c.issue_id=a.issue_id AND c.visibility_kind='public'
         ))
       )) ORDER BY a.created_at DESC,a.comment_id DESC LIMIT 1)
      UNION ALL
      (SELECT h.created_at FROM issue_history h WHERE h.issue_id=$1 AND h.field LIKE 'commentVisibility.%'
         AND (h.visibility_kind='public' OR h.next_visibility_kind='public')
       ORDER BY h.created_at DESC,h.id DESC LIMIT 1)
    ) public_changes),'') AS comment,
      coalesce((SELECT created_at::text FROM issue_history WHERE issue_id=$1 AND field='attachment'
        ORDER BY created_at DESC,id DESC LIMIT 1),'') AS attachment,
      (SELECT revision::text FROM peer_sync_worklog_versions WHERE issue_id=$1) AS worklog`,[issueId]);
  return {...result!,worklog:result?.worklog??'0'};
}
