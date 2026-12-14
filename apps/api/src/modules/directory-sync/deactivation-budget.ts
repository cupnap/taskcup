import type {PoolClient} from 'pg';

export type DeactivationPolicy = {id:string;max_deactivation_percent:number};

export async function activeDirectoryCount(client:PoolClient,sourceId:string) {
  const {rows:[row]} = await client.query<{count:number}>(`SELECT count(*)::int AS count FROM directory_sync_users d
    JOIN users u ON u.id=d.user_id WHERE d.source_id=$1 AND d.removed_at IS NULL AND u.active
      AND u.deleted_at IS NULL AND u.deletion_at IS NULL`,[sourceId]);
  return row!.count;
}

// The caller serializes each source. A persisted reservation commits with the corresponding change.
export async function reserveDeactivations(client:PoolClient,source:DeactivationPolicy,ids:string[],
  activeCount:number,minimum=0,preview=false) {
  if (!ids.length) return true;
  const max = source.max_deactivation_percent;
  if (max===0) return false;
  await client.query(`DELETE FROM directory_sync_deactivation_events
    WHERE source_id=$1 AND occurred_at<=statement_timestamp()-interval '24 hours'`,[source.id]);
  const {rows:[window]} = await client.query<{used:number;baseline:number|null;additional:number}>(`
    WITH events AS MATERIALIZED (SELECT id,user_id,baseline,occurred_at FROM directory_sync_deactivation_events WHERE source_id=$1)
    SELECT (SELECT count(DISTINCT user_id)::int FROM events) AS used,
      (SELECT baseline FROM events ORDER BY occurred_at,id LIMIT 1) AS baseline,
      (SELECT count(DISTINCT incoming.user_id)::int FROM unnest($2::uuid[]) AS incoming(user_id)
        WHERE NOT EXISTS(SELECT FROM events e WHERE e.user_id=incoming.user_id)) AS additional`,
  [source.id,ids]);
  if (max<100 && window!.used+window!.additional>Math.max(minimum,Math.floor((window!.baseline??activeCount)*max/100)))
    return false;
  if (!preview) await client.query(`INSERT INTO directory_sync_deactivation_events(source_id,user_id,baseline)
    SELECT DISTINCT $1::uuid,id,$3::int FROM unnest($2::uuid[]) id`,[source.id,ids,activeCount]);
  return true;
}
