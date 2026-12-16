import {commentAudienceColumns,type CommentAudience} from './comment-access';
import {createHash,createHmac} from 'node:crypto';
import {checkDocument} from '@taskcup/shared';
import {clusterSigningKey} from '../../core/pagination';
import type {Database,Transaction} from '../../core';
import {documentMarkdown} from './documents';

export function withdrawnCommentProof(signingKey:string,issueId:string,commentId:string,hash:string) {
  return createHmac('sha256',signingKey).update(JSON.stringify(['withdrawn-public-comment',issueId,commentId,hash])).digest('hex');
}

// Older readers received the public comment UUID and retained a SHA-256 fingerprint
// of its rendered body. Record only keyed commitments while purging those revisions.
export async function captureWithdrawnComment(db:Database,tx:Transaction,issueId:string,commentId:string) {
  const {client}=tx;
  const {rows:[row]}=await client.query<{key:string;body:string;body_doc:unknown}>(`
    SELECT concat(p.key,'-',i.number) AS key,c.body,c.body_doc
    FROM issue_comments c JOIN issues i ON i.id=c.issue_id JOIN projects p ON p.id=i.project_id
    WHERE c.id=$1 AND c.issue_id=$2 AND c.visibility_kind='public'`,[commentId,issueId]);
  if (!row) return [];
  const revisions=await client.query<{value:unknown}>(`
    SELECT v.value FROM issue_history h CROSS JOIN LATERAL (VALUES(h.old_value),(h.new_value)) v(value)
    WHERE h.issue_id=$1 AND h.field=$2 AND h.visibility_kind='public' AND h.next_visibility_kind='public'`,[issueId,'commentBody.'+commentId]);
  const key=await clusterSigningKey(db,client);
  const old=new Set<string>();
  for (const value of [row.body_doc??row.body,...revisions.rows.map(r=>r.value)]) {
    const doc=checkDocument(value);
    const body=typeof value==='string'?value:doc.ok?documentMarkdown({text:'',doc:doc.document},row.key):undefined;
    if (body===undefined) continue;
    const hash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
    old.add(withdrawnCommentProof(key,issueId,commentId,hash));
  }
  return [...old];
}

export async function recordWithdrawnComment(tx:Transaction,issueId:string,proofs:string[]) {
  if (!proofs.length) return;
  await tx.client.query(`INSERT INTO peer_sync_withdrawn_comment_versions(issue_id,proof)
    SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING`,[issueId,proofs]);
}

export async function lockWithdrawnCommentAudience(tx:Transaction,projectId:string,issueId:string,id:string) {
  const {rows:[row]}=await tx.client.query<CommentAudience>(`SELECT ${commentAudienceColumns('c')} FROM issue_comments c
    JOIN issues i ON i.id=c.issue_id WHERE i.project_id=$1 AND c.issue_id=$2 AND c.id=$3 FOR UPDATE OF c`,[projectId,issueId,id]);
  return row;
}
