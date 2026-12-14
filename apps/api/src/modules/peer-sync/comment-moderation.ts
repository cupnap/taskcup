import {createHmac,timingSafeEqual} from 'node:crypto';
import {taskcupUnion,idSchema,issueCommentTextSchema,type Actor} from '@taskcup/shared';
import {z} from 'zod';
import type {Transaction} from '../../core';
import {clusterSigningKey} from '../../core/pagination';
import {withdrawnCommentProof} from '../issues';
import {peerTimestamp} from './field-versions';
import type {PeerSyncStore} from './sync-store';

export const moderationReceipt=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const witnessedComment=taskcupUnion([z.object({id:idSchema,receipt:moderationReceipt}).strict(),
  z.object({id:idSchema,previousHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict()]);
export const moderationRequest=z.object({issueId:idSchema,projects:z.array(z.string().min(1).max(100)).min(1).max(102),copies:z.array(witnessedComment).min(1).max(100)}).strict();
export const moderationResult=z.array(z.discriminatedUnion('operation',[
  z.object({id:idSchema,operation:z.literal('remove')}),
  z.object({id:idSchema,operation:z.literal('redact'),body:issueCommentTextSchema,redactedAt:peerTimestamp,withheld:z.boolean()}),
])).max(100).refine(rows=>rows.every(change=>change.operation!=='redact' || !change.withheld || change.body==='▇▇▇▇'));
export type Moderation=z.infer<typeof moderationResult>[number];
export type Witness=z.infer<typeof witnessedComment>;

export function copyReceipt(key:string,actor:Actor,projectId:string,issueId:string,id:string) {
  return createHmac('sha256',key).update(JSON.stringify(['peer-sync.comment-moderation',actor.id,actor.token?.id,projectId,issueId,id])).digest('base64url');
}

// A copy can be withdrawn after visibility changes. Only the exact public revision
// produced by moderation may leave an archived issue, and only with current read access.
export async function readModeration(store:PeerSyncStore,tx:Transaction,actor:Actor,projectId:string,issueId:string,ids:string[],canSendBody=true) {
  const {client}=tx;
  const readable=canSendBody && await store.reader.canRead(actor,issueId,projectId,false,client,true);
  const maySend="$4 AND i.deleted_at IS NULL AND i.security_level_id IS NULL AND NOT p.archived AND NOT c.redaction_withheld AND c.body_version=c.redacted_body_version";
  const {rows}=await client.query<Moderation>(`
    SELECT copies.id,CASE WHEN c.id IS NULL THEN 'remove' ELSE 'redact' END AS operation,
      CASE WHEN ${maySend} THEN c.body ELSE '▇▇▇▇' END AS body,
      (${maySend}) IS NOT TRUE AS withheld,
      to_char(coalesce(c.redacted_source_at,c.redacted_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "redactedAt"
    FROM unnest($3::uuid[]) copies(id) JOIN issues i ON i.id=$1 AND i.project_id=$2 JOIN projects p ON p.id=i.project_id
    LEFT JOIN issue_comments c ON c.id=copies.id AND c.issue_id=i.id
    WHERE c.id IS NULL OR c.redacted_at IS NOT NULL`,[issueId,projectId,ids,readable]);
  return rows.map(row=>row.operation==='remove'?{id:row.id,operation:row.operation}:row);
}

export async function witnessedModeration(store:PeerSyncStore,actor:Actor,request:z.infer<typeof moderationRequest>) {
  return store.db.transaction(async tx=>{
    const {client}=tx;
    await store.access.lockPermissionChanges(client,'shared');
    const {rows:[project]}=await client.query<{id:string}>(`
      SELECT p.id FROM issues i JOIN projects p ON p.id=i.project_id
      WHERE i.id=$1 AND (p.id::text=ANY($2) OR lower(p.key)=ANY($2)) FOR SHARE OF i`,[request.issueId,request.projects.map(id=>id.toLowerCase())]);
    if (!project) return [];
    const key=await clusterSigningKey(store.db,client);
    const signed:string[]=[],legacy:{id:string;proof:string}[]=[];
    for (const copy of request.copies) {
      if ('previousHash' in copy)
        legacy.push({id:copy.id,proof:withdrawnCommentProof(key,request.issueId,copy.id,copy.previousHash)});
      else if (timingSafeEqual(Buffer.from(copy.receipt),Buffer.from(copyReceipt(key,actor,project.id,request.issueId,copy.id))))
        signed.push(copy.id);
    }
    const result=signed.length?await readModeration(store,tx,actor,project.id,request.issueId,signed):[];
    if (legacy.length) {
      // A caller holding only an old fingerprint can invalidate that exact public
      // revision. It never acquires the right to read a later, private replacement.
      const archived=await store.reader.canRead(actor,request.issueId,project.id,false,client,true);
      const trash=!archived && await store.access.can(actor,'issue-ops.trash.view',{projectId:project.id},client,'read') &&
        await store.reader.canRead(actor,request.issueId,project.id,true,client);
      if (archived || trash) {
        result.push(...await readModeration(store,tx,actor,project.id,request.issueId,legacy.map(copy=>copy.id)));
      } else {
        const {rows}=await client.query<{id:string}>(`
          SELECT candidate.id FROM jsonb_to_recordset($2::jsonb) candidate(id uuid,proof text)
          JOIN peer_sync_withdrawn_comment_versions v ON v.issue_id=$1 AND v.proof=candidate.proof`,[request.issueId,JSON.stringify(legacy)]);
        if (rows.length) result.push(...await readModeration(store,tx,actor,project.id,request.issueId,rows.map(r=>r.id),false));
      }
    }
    return result;
  });
}
