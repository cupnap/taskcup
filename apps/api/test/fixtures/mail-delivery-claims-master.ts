// Dispatcher from the previous release (mail/delivery-claims.ts) for mixed-version recovery tests.
import type {PoolClient, QueryResultRow} from 'pg';
import {takeFairQueueTurn} from '../../src/core/fair-queue';

type MailLane = 'security'|'transactional'|'bulk';
const laneOf = (d:string) => `mail_delivery_lane(${d}.notice_owner_id,${d}.digest,${d}.bulk_project_id,${d}.security_kind,${d}.verify_address)`;
const ownerOf = (d:string) => `coalesce(${d}.notice_owner_id,${d}.bulk_project_id,${d}.user_id)`;
const ready = (alias:string) => `${alias}.state IN ('queued','retry') AND ${alias}.available_at<=statement_timestamp()`;

async function claim<Job extends QueryResultRow>(client:PoolClient,lane:MailLane,workerId:string|null,ownerQuota?:number) {
  // The fast lane probe keeps idle owners and delayed retries out of the priority check.
  if (!(await client.query(`SELECT 1 FROM mail_delivery d WHERE ${laneOf('d')}=$1 AND ${ready('d')} LIMIT 1`,[lane])).rowCount) return;
  const eligible = `
    SELECT 1 FROM mail_delivery candidate
    WHERE ${laneOf('candidate')}=$1 AND ${ownerOf('candidate')}=turn.owner_id AND ${ready('candidate')}`;
  const limited = eligible+` AND (SELECT count(*) FROM (
    SELECT 1 FROM mail_delivery active JOIN mail_delivery_workers worker ON worker.id=active.claim_worker_id
    WHERE ${laneOf('active')}=$1 AND ${ownerOf('active')}=turn.owner_id AND active.state IN ('preparing','sending')
      AND active.lease_until>statement_timestamp() AND worker.alive_until>statement_timestamp() LIMIT $2
  ) in_flight)<$2`;
  // Prefer owners below quota. If none can use the slot, keep serving ready work.
  const owner = (ownerQuota ? await takeFairQueueTurn(client,'mail_delivery_turns',lane,limited,[ownerQuota]) : undefined)
    ?? await takeFairQueueTurn(client,'mail_delivery_turns',lane,eligible);
  if (!owner) return;
  const dispatchKey = `${ownerOf('d')},d.available_at`;
  // Restrict one range of the lane/owner/time index, from the owner's first
  // possible delivery to its latest ready delivery. Stale statistics can
  // otherwise favor scanning and sorting the lane before applying the limit.
  await client.query('SET LOCAL enable_sort=off; SET LOCAL enable_incremental_sort=off');
  const {rows:[job]} = await client.query<Job>(`WITH next AS (
    SELECT d.id FROM mail_delivery d WHERE ${laneOf('d')}=$1 AND d.state IN ('queued','retry')
      AND (${dispatchKey})>=($2,'-infinity'::timestamptz)
      AND (${dispatchKey})<=($2,statement_timestamp())
    ORDER BY ${dispatchKey},d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED
  )
  UPDATE mail_delivery d SET state='preparing',attempts=attempts+1,
    lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '60 seconds',claim_worker_id=$3
    FROM next WHERE d.id=next.id RETURNING d.*,
      EXISTS (SELECT 1 FROM issue_ops_mail_shares s WHERE s.delivery_id=d.id) AS "workItemShare"`,[lane,owner,workerId]);
  await client.query('SET LOCAL enable_sort=DEFAULT; SET LOCAL enable_incremental_sort=DEFAULT');
  return job ? {job,lane} : undefined;
}

export async function claimMailDelivery<Job extends QueryResultRow>(
  client:PoolClient,ownerQuota:number,bulkSlot:boolean,workerId:string|null=null,transactionalSlot=true,
) {
  return await claim<Job>(client,'security',workerId)
    ?? (transactionalSlot ? await claim<Job>(client,'transactional',workerId,ownerQuota) : undefined)
    ?? (bulkSlot && transactionalSlot ? claim<Job>(client,'bulk',workerId,ownerQuota) : undefined);
}
