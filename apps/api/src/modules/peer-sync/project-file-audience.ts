import {documentReferences} from '@taskcup/shared';
import type {Transaction} from '../../core';
import type {SourceFileAudience,SourceItem,SourceRenderContext} from './project-source';

export function lacksFileAudience(item:SourceItem,context:SourceRenderContext) {
  return item.kind==='attachment' && context.ownedFileReferences?.has(item.id) && !context.approvedFiles?.has(item.id) &&
    item.publicCommentIds!==undefined && !item.publicCommentIds.length && !item.issueBody;
}

export async function holdCommentFiles(tx:Transaction,binding:string,commentIds?:readonly string[]) {
  await holdFiles(tx,binding,commentIds);
}

export async function holdOwnedFile(tx:Transaction,binding:string,file:string,review:boolean) {
  return holdFiles(tx,binding,undefined,file,review);
}

async function holdFiles(tx:Transaction,binding:string,commentIds?:readonly string[],file?:string,review=true) {
  const {rows:[result]}=await tx.client.query<{held:boolean}>(`WITH held AS (
    UPDATE issue_attachments a SET held_issue_id=a.issue_id,issue_id=NULL
    FROM peer_sync_items r JOIN peer_sync_bindings b ON b.id=r.binding_id
    WHERE r.binding_id=$1 AND r.kind='attachment' AND r.origin='remote' AND r.local_id=a.id AND b.issue_id=a.issue_id
      AND cardinality(r.public_comment_ids)>0 AND ($2::text[] IS NULL OR r.public_comment_ids && $2) AND ($3::text IS NULL OR r.remote_id=$3)
    RETURNING r.remote_id,a.name), review AS (
    INSERT INTO peer_project_attachment_access(binding_id,remote_id,name)
    SELECT $1,remote_id,name FROM held WHERE $4 ON CONFLICT(binding_id,remote_id) DO UPDATE SET approved=false,name=excluded.name)
    SELECT EXISTS(SELECT FROM held) AS held`,[binding,commentIds??null,file??null,review]);
  return result!.held;
}

// A source can identify media directly or resolve it while rendering a public comment.
export async function rememberCommentFiles(tx:Transaction,binding:string,items:readonly SourceItem[]) {
  for (const item of items) {
    if (item.kind!=='comment' || item.restricted || !item.body.document) continue;
    const {mediaIds}=documentReferences(item.body.document);
    if (mediaIds.length) await tx.client.query(`UPDATE peer_sync_items SET public_comment_ids=array_append(public_comment_ids,$2)
      WHERE binding_id=$1 AND kind='attachment' AND origin='remote' AND local_id=ANY($3::uuid[]) AND NOT ($2=ANY(public_comment_ids))`,
    [binding,item.id,mediaIds]);
  }
}

export async function reconcileFileAudiences(tx:Transaction,binding:string,sources:ReadonlyMap<string,SourceFileAudience>) {
  for (const [file,audience] of sources) {
    const ids=audience.publicCommentIds??[];
    if (ids.length) await tx.client.query(`UPDATE peer_sync_items SET public_comment_ids=ARRAY(
      SELECT DISTINCT id FROM unnest(public_comment_ids || $3::text[]) id ORDER BY id)
      WHERE binding_id=$1 AND kind='attachment' AND remote_id=$2 AND origin='remote' AND NOT public_comment_ids @> $3`,[binding,file,ids]);
    if (ids.length || audience.issueBody) await restoreHeldFile(tx,binding,file);
  }
}

// A file formerly confirmed private can later become ambiguous; retain the local
// hold and make the ordinary manager decision available again.
export async function reviewHeldFiles(tx:Transaction,binding:string,ids:string[]) {
  if (!ids.length) return;
  await tx.client.query(`INSERT INTO peer_project_attachment_access(binding_id,remote_id,name)
    SELECT r.binding_id,r.remote_id,a.name FROM peer_sync_items r JOIN issue_attachments a ON a.id=r.local_id
    WHERE r.binding_id=$1 AND r.kind='attachment' AND r.remote_id=ANY($2) AND a.held_issue_id IS NOT NULL
    ON CONFLICT DO NOTHING`,[binding,ids]);
}

export async function restoreHeldFile(tx:Transaction,binding:string,file:string) {
  await tx.client.query(`WITH restored AS (
    UPDATE issue_attachments a SET issue_id=a.held_issue_id,held_issue_id=NULL
    FROM peer_sync_items r JOIN peer_sync_bindings b ON b.id=r.binding_id
    WHERE r.binding_id=$1 AND r.kind='attachment' AND r.remote_id=$2 AND r.origin='remote'
      AND r.local_id=a.id AND a.held_issue_id=b.issue_id RETURNING r.remote_id)
    DELETE FROM peer_project_attachment_access WHERE binding_id=$1 AND remote_id IN (SELECT remote_id FROM restored) AND NOT approved`,
  [binding,file]);
}
