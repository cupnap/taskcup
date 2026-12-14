import {checkDocument,documentToMarkdown} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {IssueConnection} from '../issues';
import {fingerprints,type LegacyCheckpoints} from './field-merge';
import {taskcupHistoryField,patchVersionFields,type RemoteFieldRevisions} from './field-versions';
import type {PeerPatch} from './remote';

export {legacyWritesByCaller} from '../audit';

export const cutoverConflictCode='PEER_SYNC_CUTOVER_CONFLICT';
export class CutoverConflict extends ApiError {
  constructor() {super(409,cutoverConflictCode,'Save the intended field value to resolve an unconfirmed pre-upgrade export');}
}

export async function checkUnconfirmedExport(client:IssueConnection,issueId:string,sourceId:string|undefined,patch:PeerPatch) {
  // The unacknowledged sender must compare the old histories first. A timestamp
  // received from the other site cannot be compared to this site's upgrade time.
  const pending=await client.query(`
    SELECT FROM peer_sync_bindings b JOIN peer_sites s ON s.id=b.site_id AND s.provider='taskcup'
    CROSS JOIN LATERAL (SELECT CASE WHEN b.legacy_field_baseline='{}'::jsonb THEN b.baseline ELSE b.legacy_field_baseline END snapshot) ck
    CROSS JOIN jsonb_each_text($3::jsonb) candidate(field,hash)
    WHERE b.issue_id=$1 AND ($2::text IS NULL OR b.remote_id=$2) AND b.legacy_field_baseline IS NOT NULL
      AND (ck.snapshot->'remote') ? candidate.field
      AND (NOT ((ck.snapshot->'local') ? candidate.field) OR ck.snapshot->'local'->>candidate.field=candidate.hash)
    LIMIT 1`,
  [issueId,sourceId??null,JSON.stringify(fingerprints(patch))]);
  if (pending.rowCount) throw new CutoverConflict();
}

function comparable(value:unknown) {
  if (Array.isArray(value)) return JSON.stringify([...value].sort());
  const document=checkDocument(value);
  return JSON.stringify(document.ok?documentToMarkdown(document.document):value);
}

// For an interrupted export the receiver's timestamp can be the delivery time.
// Match its current value against ancestors of the sender's current edit. These
// values stay on the originating site. An inconclusive bounded page requires
// confirmation rather than walking an unbounded activity history in a request.
export async function legacySuccessors(client:IssueConnection,issueId:string,since:Date|null,fields:string[],inbound:PeerPatch) {
  const values=new Map<string,unknown>(Object.entries({...inbound,...inbound.mapped}));
  const candidates=patchVersionFields(inbound).filter(field=>fields.includes(field));
  if (!candidates.length) return new Set<string>();
  const requested=candidates.map(field=>({field,history:taskcupHistoryField(field)}));
  const {rows}=await client.query<{field:string;old_value:unknown}>(`
    SELECT r.field,h.old_value FROM jsonb_to_recordset($2::jsonb) r(field text,history text)
    CROSS JOIN LATERAL (
      SELECT old_value FROM issue_history WHERE issue_id=$1 AND field=r.history AND created_at>=coalesce($3,'-infinity'::timestamptz)
      ORDER BY created_at DESC,id DESC LIMIT 65
    ) h`,[issueId,JSON.stringify(requested),since]);
  const successors=new Set<string>();
  for (const field of candidates) {
    const chain=rows.filter(row=>row.field===field);
    const target=comparable(values.get(field));
    if (chain.some(row=>comparable(row.old_value)===target)) successors.add(field);
    else if (chain.length===65) throw new CutoverConflict();
  }
  return successors;
}

export async function confirmedSuccessors(client:IssueConnection,issueId:string,since:Date|null,observed:Date|null,
  checkpoints:LegacyCheckpoints,peer:Extract<RemoteFieldRevisions,{kind:'taskcup'}>,inbound:PeerPatch) {
  const fields=patchVersionFields(inbound);
  const known=new Set(peer.legacyWrites),unknown=new Set(peer.unverified);
  const pending=fields.filter(field=>checkpoints[field]==='pending' && (known.has(field)||unknown.has(field)));
  const successors=await legacySuccessors(client,issueId,since,pending,inbound);
  for (const field of pending) {
    if (successors.has(field)!==known.has(field)) throw new CutoverConflict();
  }
  for (const field of fields) {
    if (checkpoints[field]!=='acknowledged') continue;
    if (known.has(field)) successors.add(field);
    else if (unknown.has(field)) {
      // The acknowledged fingerprint identifies the current remote value.
      // An edit strictly before that observation cannot be a subsequent revert.
      const revision=peer.values[field];
      if (!observed || !revision || revision.updatedAt>=observed.getTime()) throw new CutoverConflict();
      successors.add(field);
    }
  }
  return successors;
}
