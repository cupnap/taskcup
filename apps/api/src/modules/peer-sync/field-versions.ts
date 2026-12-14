import {taskcupUnion,taskcupRecord,preciseDateTimeCheck,taskcupNumber,idSchema,peerSyncLocalField} from '@taskcup/shared';
import {z} from 'zod';
import type {IssueConnection} from '../issues';
import type {PeerPatch} from './remote';

const historyFieldNames:Record<string,string>={
  title:'title',description:'description',labels:'labels',dueDate:'dueDate',priority:'priorityId',status:'statusId',resolutionId:'resolution',
};
const jiraHistoryField:Record<string,string>={
  title:'summary',description:'description',labels:'labels',dueDate:'duedate',priority:'priority',status:'status',
};
export const coreVersionFields=['title','description','labels','dueDate','priority','status'] as const;
export const peerVersionField=taskcupUnion([z.enum(coreVersionFields),peerSyncLocalField]);
export const fieldVersionsSchema=taskcupRecord(z.string(),taskcupNumber().int().nonnegative());
export const fieldRevisionSchema=z.object({
  id:idSchema,updatedAt:taskcupNumber().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  submillisecond:taskcupNumber().int().min(0).max(999).optional(),
}).strict();
export const fieldRevisionsSchema=taskcupRecord(z.string(),fieldRevisionSchema);
export const cutoverRevisionsSchema=z.object({revisions:fieldRevisionsSchema,legacyWrites:z.array(peerVersionField),unverified:z.array(peerVersionField)});
export const peerTimestamp=z.string().check(preciseDateTimeCheck(6)).refine(value=>!value.startsWith('0000'));
export type FieldRevisions=z.infer<typeof fieldRevisionsSchema>;
export type RemoteFieldRevisions={kind:'taskcup';values:FieldRevisions;legacyWrites?:string[];unverified?:string[]}|{kind:'jira'|'legacy-taskcup';values:Record<string,number>};

export function taskcupHistoryField(field:string) {
  return historyFieldNames[field]??field;
}

export function jiraField(field:string) {
  return jiraHistoryField[field]??field;
}

export function jiraHistoryName(field:string) {
  return field.toLowerCase().replace(/\s/gu,'');
}

export function patchVersionFields({mapped,...patch}:PeerPatch) {
  return [...Object.keys(patch),...Object.keys(mapped??{})];
}

export function revisionsForPatch(patch:PeerPatch,revisions:FieldRevisions,created:{id:string;updatedAt:number}):FieldRevisions {
  return Object.fromEntries(patchVersionFields(patch).map(field=>[field,revisions[field]??created]));
}

export async function taskcupWriteVersion(client:IssueConnection,issueId:string) {
  const {rows:[row]}=await client.query<{version:string}>(`
    SELECT to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version FROM issues WHERE id=$1`,[issueId]);
  return row?.version;
}

export async function taskcupFieldRevisions(client:IssueConnection,issueId:string,fields:readonly string[]):Promise<FieldRevisions> {
  const {rows}=await client.query<FieldRevisions[string] & {field:string}>(`
    SELECT requested.field,coalesce(origin.source_id,latest.id) AS id,
      coalesce(origin.updated_at_ms,floor(extract(epoch FROM latest.created_at)*1000))::float8 AS "updatedAt",
      coalesce(origin.submillisecond,extract(microseconds FROM latest.created_at)::int % 1000) AS submillisecond
    FROM unnest($2::text[]) requested(field)
    CROSS JOIN LATERAL (
      SELECT id,created_at FROM issue_history
      WHERE issue_id=$1 AND field=requested.field
      ORDER BY created_at DESC,id DESC LIMIT 1
    ) latest
    LEFT JOIN peer_sync_field_origins origin ON origin.history_id=latest.id`,[issueId,[...new Set(fields.map(taskcupHistoryField))]]);
  const revisions=new Map(rows.map(({field,...revision})=>[field,revision]));
  return Object.fromEntries(fields.flatMap(field=>{
    const revision=revisions.get(taskcupHistoryField(field));
    return revision===undefined?[]:[[field,revision]];
  }));
}

export async function rememberTaskcupFieldOrigins(client:IssueConnection,issueId:string,revisions:FieldRevisions) {
  const fields=Object.entries(revisions).map(([field,revision])=>({...revision,field:taskcupHistoryField(field)}));
  if (!fields.length) return;
  // Only actual changes recorded by this transaction inherit the peer's revision.
  await client.query(`
    INSERT INTO peer_sync_field_origins(history_id,source_id,updated_at_ms,submillisecond)
    SELECT h.id,r.id,r."updatedAt",coalesce(r.submillisecond,0)
    FROM issue_history h
    JOIN jsonb_to_recordset($2::jsonb) r(field text,id uuid,"updatedAt" bigint,submillisecond int) ON h.field=r.field
    WHERE h.issue_id=$1 AND h.webhook_writer=pg_current_xact_id_if_assigned() AND h.webhook_writer IS NOT NULL
    ON CONFLICT(history_id) DO NOTHING`,[issueId,JSON.stringify(fields)]);
}
