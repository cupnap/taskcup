import {pairWritesAllowed} from './project-direction';
import {fairQueueTurnCtes} from '../../core/fair-queue';
import type {Database} from '../../core';

export type SyncWork={
  subjectId:string|null;projectId:string;siteId:string;leaseId:string;revision:string|null;
};
export type SyncOutcome='synced'|'conflict'|'retry'|'stopped'|'interrupted'|'creation-pending'|'polled'|'poll-stopped'|'auth-blocked';

export const peerSyncWork = 'peer-sync.reconcile';
const ready=`b.sync_ready_at<=statement_timestamp()`;
const pollable=(owner:string)=>`EXISTS(SELECT FROM peer_sync_bindings b
  WHERE b.site_id=${owner}.id AND b.remote_id IS NOT NULL AND b.sync_ready_at IS NOT NULL)`;
const pollReady=(owner:string)=>`${owner}.enabled AND ${owner}.sync_poll_at<=statement_timestamp() AND ${pollable(owner)}`;
const available=`turn.enabled AND ${pairWritesAllowed('turn.id')} AND coalesce(turn.sync_lease_until,'-infinity')<=statement_timestamp()
  AND coalesce(turn.sync_backoff_until,'-infinity')<=statement_timestamp()
  AND NOT turn.sync_access_revoked
  AND EXISTS(SELECT FROM peer_sync_configurations c WHERE c.site_id=turn.id AND c.enabled AND (
    EXISTS(SELECT FROM peer_sync_bindings b WHERE b.site_id=turn.id AND ${ready}) OR (${pollReady('turn')})
  ))`;

export async function claimSyncWork(db:Database) {
  return db.transaction(async ({client})=>{
    const turn=fairQueueTurnCtes({
      owners:'peer_sites',ownerColumn:'id',positionColumn:'sync_dispatched_at',advance:'clock_timestamp()',
      ready:available,
    });
    const {rows:[owner]}=await client.query<{owner_id:string}>(`WITH ${turn} SELECT owner_id FROM dispatched`);
    if (!owner) return;
    const {rows:[work]}=await client.query<SyncWork>(`
      WITH next AS (
        SELECT candidate.id,candidate.sync_revision FROM (
          (SELECT b.id,b.sync_revision,b.sync_ready_at AS ready_at FROM peer_sync_bindings b
            WHERE b.site_id=$1 AND ${ready} ORDER BY b.sync_ready_at,b.id LIMIT 1)
          UNION ALL
          SELECT NULL,NULL,s.sync_poll_at FROM peer_sites s WHERE s.id=$1 AND ${pollReady('s')}
        ) candidate ORDER BY candidate.ready_at,candidate.id LIMIT 1
      )
      UPDATE peer_sites site SET sync_lease_id=gen_random_uuid(),sync_lease_until=clock_timestamp()+interval '90 seconds'
      FROM next WHERE site.id=$1 RETURNING next.id AS "subjectId",site.project_id AS "projectId",
        site.id AS "siteId",site.sync_lease_id AS "leaseId",next.sync_revision::text AS revision`,[owner.owner_id]);
    return work;
  });
}

export async function nextSyncWork(db:Database) {
  const {rows:[next]}=await db.pool.query<{waitMs:number|null}>(`
    SELECT CASE WHEN EXISTS (SELECT FROM peer_sites turn WHERE ${available}) THEN 0
      ELSE (
        SELECT extract(epoch FROM min(greatest(due.ready_at,s.sync_lease_until,s.sync_backoff_until))
          -statement_timestamp())::float8*1000
        FROM peer_sites s JOIN peer_sync_configurations c ON c.site_id=s.id AND c.enabled
        CROSS JOIN LATERAL (SELECT least(
          (SELECT b.sync_ready_at FROM peer_sync_bindings b WHERE b.site_id=s.id AND b.sync_ready_at IS NOT NULL
            ORDER BY b.sync_ready_at,b.id LIMIT 1),
          (SELECT s.sync_poll_at WHERE s.sync_poll_at IS NOT NULL AND ${pollable('s')})
        ) AS ready_at) due
        WHERE s.enabled AND ${pairWritesAllowed('s.id')} AND NOT s.sync_access_revoked AND due.ready_at IS NOT NULL
      ) END AS "waitMs"`);
  return next?.waitMs;
}

export function finishSyncWork(db:Database,work:SyncWork,outcome:SyncOutcome) {
  return db.transaction(async ({client})=>{
    const {rowCount}=await client.query(`
      UPDATE peer_sites SET sync_lease_id=NULL,sync_lease_until=NULL,
        sync_failures=CASE WHEN $3='retry' THEN least(sync_failures+1,9)
          WHEN $3='interrupted' THEN sync_failures ELSE 0 END,
        sync_backoff_until=CASE WHEN $3='retry' THEN clock_timestamp()+least(300,power(2,sync_failures))*interval '1 second'
          WHEN $3='interrupted' THEN sync_backoff_until END,
        sync_poll_at=CASE WHEN $3='poll-stopped' AND sync_poll_at<=statement_timestamp()
          THEN clock_timestamp()+interval '1 hour' ELSE sync_poll_at END
      WHERE id=$1 AND sync_lease_id=$2`,[work.siteId,work.leaseId,outcome]);
    if (!rowCount || !work.subjectId) return;
    await client.query(`
      UPDATE peer_sync_bindings SET sync_ready_at=CASE
        WHEN $4='auth-blocked' THEN statement_timestamp()
        WHEN $4='retry' THEN clock_timestamp()+least(3600,power(2,sync_failures))*interval '1 second'
        WHEN sync_revision<>$3::bigint THEN sync_ready_at
        WHEN $4='stopped' THEN clock_timestamp()+interval '1 hour'+(abs(hashtextextended(id::text,0)%600))*interval '1 second'
        WHEN $4='synced' THEN clock_timestamp()+interval '6 hours'
          + (abs(hashtextextended(id::text,0)%3600))*interval '1 second'
        WHEN $4='conflict' THEN clock_timestamp()+interval '1 second'
        WHEN $4='creation-pending' THEN clock_timestamp()+interval '30 seconds'
        ELSE sync_ready_at END,
        sync_failures=CASE WHEN $4='retry' THEN least(sync_failures+1,12) WHEN $4='interrupted' THEN sync_failures ELSE 0 END
      WHERE id=$1 AND site_id=$2`,[work.subjectId,work.siteId,work.revision,outcome]);
  });
}

// Issues of projects transferred from this site write back through its credential as well.
export function resumeStoppedPairs(client:{query:(sql:string,values:unknown[])=>Promise<unknown>},siteId:string) {
  return client.query(`UPDATE peer_sync_bindings SET sync_ready_at=statement_timestamp(),sync_failures=0
    WHERE site_id IN (SELECT $1::uuid UNION ALL SELECT p.site_id FROM peer_project_passes p WHERE p.source_site_id=$1)
      AND state<>'synced' AND sync_ready_at>statement_timestamp()`,[siteId]);
}
