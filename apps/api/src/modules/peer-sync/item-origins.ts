import {createHash} from 'node:crypto';
import {idSchema} from '@taskcup/shared';
import type {Transaction} from '../../core';

const tables={
  comment:{origins:'peer_sync_comment_origins',column:'comment_id',items:'issue_comments',publicFilter:"AND visibility_kind='public'"},
  worklog:{origins:'peer_sync_worklog_origins',column:'worklog_id',items:'worklog_entries',publicFilter:'AND restriction IS NULL'},
  attachment:{origins:'peer_sync_attachment_origins',column:'attachment_id',items:'issue_attachments',publicFilter:''},
} as const;
export type OriginKind=keyof typeof tables;

export function itemOrigin(kind:OriginKind,alias:'c'|'w'|'a') {
  const {origins,column}=tables[kind];
  return `SELECT source_id FROM ${origins} WHERE issue_id=${alias}.issue_id AND ${column}=${alias}.id`;
}

export function itemReceiptId(...identity:string[]) {
  const hex=createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20,32)}`;
}

export async function rememberNativeItem({client}:Transaction,kind:OriginKind,issueId:string,id:string) {
  // Keep the native receipt separate so older comment peers still see a
  // native item as authored here during a rolling upgrade.
  await client.query(`
    INSERT INTO peer_sync_native_items(issue_id,kind,item_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[issueId,kind,id]);
}

// Both inbound paths hold the issue row lock before resolving an origin, and
// commit the item, event and origin together. Keep the receipt after deletion
// so an in-flight replay cannot restore a removed source.
export async function receiveItem<T extends {id:string}>(tx:Transaction,kind:OriginKind,issueId:string,source:string|undefined,
  create:()=>Promise<T>):Promise<T|{id:string}> {
  const parsed=idSchema.safeParse(source);
  if (!parsed.success) return create();
  const sourceId=parsed.data;
  const {origins,column,items,publicFilter}=tables[kind];
  const {rows:[saved]}=await tx.client.query<{id:string}>(`
    SELECT ${column} AS id FROM ${origins} WHERE issue_id=$1 AND source_id=$2
    UNION ALL SELECT item_id FROM peer_sync_native_items WHERE issue_id=$1 AND item_id=$2 AND kind=$3
    LIMIT 1`,[issueId,sourceId,kind]);
  if (saved) return saved;
  const {rows:[native]}=await tx.client.query<{id:string}>(`
    SELECT id FROM ${items} WHERE issue_id=$1 AND id=$2 ${publicFilter}`,[issueId,sourceId]);
  if (native) {
    await rememberNativeItem(tx,kind,issueId,sourceId);
    return native;
  }
  const result=await create();
  await tx.client.query(`INSERT INTO ${origins}(issue_id,source_id,${column}) VALUES($1,$2,$3)`,[issueId,sourceId,result.id]);
  return result;
}
