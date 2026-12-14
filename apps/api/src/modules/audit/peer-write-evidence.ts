import type {PoolClient} from 'pg';
import {timeoutMs} from '../../core/outbox';

const originsInstalled="(SELECT applied_at FROM taskcup_migrations WHERE name='4096_peer_sync_revision_origins.sql')";

// A token PATCH produced both rows in one PostgreSQL transaction. The old
// issue history alone identifies a person, who could also have edited in the UI.
// Retention or a rotated credential can leave the import unprovable.
export async function legacyWritesByCaller(client:Pick<PoolClient,'query'>,issueId:string,credentialId:string|undefined,revisions:Readonly<Record<string,{id:string}>>,observedAt?:string) {
  const values=Object.entries(revisions).map(([field,{id}])=>({field,id}));
  const {rows}=await client.query<{field:string;confirmed:boolean}>(`
    SELECT r.field,($5::timestamptz IS NOT NULL AND h.created_at>=$5 AND NOT EXISTS(
      SELECT FROM issue_history earlier WHERE earlier.issue_id=h.issue_id AND earlier.field=h.field
        AND earlier.created_at>=$5 AND (earlier.created_at,earlier.id)<(h.created_at,h.id)
    ) AND EXISTS(
      SELECT FROM (
        SELECT a.object_id,a.credential_id,a.via,a.route,a.method,a.xmin AS writer FROM audit_entries a
        WHERE a.actor_id=h.actor_id AND a.at>=h.created_at AND a.at<=h.created_at+$4::float8*interval '1 millisecond'
        ORDER BY a.at,a.id OFFSET 0
      ) log
      WHERE log.object_id=h.issue_id AND log.credential_id=$3 AND log.via IN ('service','token')
        AND log.method='PATCH' AND log.route='/issues/:issueKey' AND log.writer=h.webhook_writer::xid
    )) AS confirmed FROM jsonb_to_recordset($1::jsonb) r(field text,id uuid)
    JOIN issue_history h ON h.id=r.id AND h.issue_id=$2
    WHERE h.created_at<=${originsInstalled}
      AND NOT EXISTS(SELECT FROM peer_sync_field_origins o WHERE o.history_id=h.id)`,
  [JSON.stringify(values),issueId,credentialId??null,timeoutMs('DATABASE_TRANSACTION_TIMEOUT_MS',10_000),observedAt??null]);
  return {legacyWrites:rows.filter(row=>row.confirmed).map(row=>row.field),
    unverified:rows.filter(row=>!row.confirmed).map(row=>row.field)};
}

