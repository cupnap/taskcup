import type {PoolClient, QueryResultRow} from 'pg';

type FairQueue = {
  table: string;
  owners: string;
  ownerColumn: string;
  dispatchSequence: string;
  ready: string;
  orderBy: string;
  ownerAvailable?: string;
  skipLockedOwner?: boolean;
  /** Owners keep `next_turn_at`, the time their next job is due (kept by the database), and `last_turn_at`. */
  turns?: boolean;
  jobOwnerColumn?: string;
  jobColumns?: string;

};

export function fairQueueDispatch({owners,ownerColumn,dispatchSequence,turns}:Pick<FairQueue,'owners'|'ownerColumn'|'dispatchSequence'|'turns'>,owner:string) {
  return `UPDATE ${owners} SET last_dispatch=nextval('${dispatchSequence}')${turns ? ',last_turn_at=statement_timestamp()' : ''}
    WHERE ${ownerColumn}=${owner}`;
}

/**
 * One dispatch per owner's turn. The owner row also serializes slot admission. With turns, an owner
 * whose jobs all wait for a later time stays out of the walk, so the choice does not grow with them.
 */
export function fairQueueHead(queue:FairQueue, lock = false) {
  const {table,owners,ownerColumn,ready,orderBy,ownerAvailable,skipLockedOwner,turns,jobOwnerColumn=ownerColumn,jobColumns='j.*'}=queue;
  return `next_owner AS MATERIALIZED (
    SELECT o.${ownerColumn} FROM ${owners} o
    WHERE ${turns ? 'o.next_turn_at<=statement_timestamp() AND ' : ''}EXISTS (SELECT 1 FROM ${table} j WHERE j.${jobOwnerColumn}=o.${ownerColumn} AND ${ready})
      ${ownerAvailable ? 'AND ('+ownerAvailable+')' : ''}
    ORDER BY ${turns ? 'o.next_turn_at,' : ''}o.last_dispatch,o.${ownerColumn} LIMIT 1 ${lock ? 'FOR UPDATE OF o '+(skipLockedOwner ? 'SKIP LOCKED' : '') : ''}
  ), next AS MATERIALIZED (
    SELECT ${jobColumns} FROM next_owner o JOIN ${table} j ON j.${jobOwnerColumn}=o.${ownerColumn}
    WHERE ${ready} ORDER BY ${orderBy} LIMIT 1 ${lock ? 'FOR UPDATE OF j SKIP LOCKED' : ''}
  )`;
}

export function fairQueueCtes(queue:FairQueue) {
  const {ownerColumn,jobOwnerColumn=ownerColumn} = queue;
  return `${fairQueueHead(queue,true)}, dispatched AS (
    ${fairQueueDispatch(queue,'(SELECT '+jobOwnerColumn+' FROM next)')}
  )`;
}

type LaneQueue = {
  owners: string;
  ownerColumn: string;
  positionColumn: string;
  advance: string;
  ready: string;
  lane?: string;
  source?: string;
  precedence?: string;
  lock?: false;
  job?: {join:string; columns:string; order:string; lock:string};
};

// A dispatch selects one eligible owner in turn order and moves that owner to
// the back in the same transaction. A queue can claim a job in the same query
// or hold the owner row while it claims a bounded batch.
export function fairQueueNextCte(name:string,{owners,ownerColumn,positionColumn,ready,lane,source,precedence,lock,job}:Omit<LaneQueue,'advance'>) {
  const sameLane = lane ? `turn.lane=${lane} AND ` : '';
  const lockTarget = lock===false ? false : job?.lock ?? 'turn';
  return `${name} AS MATERIALIZED (
    SELECT turn.${ownerColumn} AS queue_owner_id${job ? ','+job.columns : ''}
    FROM ${source ?? owners+' turn'} ${job?.join??''}
    WHERE ${sameLane}(${ready})
    ORDER BY ${precedence ? precedence+',' : ''}turn.${positionColumn},${job?.order??'turn.'+ownerColumn}
    LIMIT 1${lockTarget ? ' FOR UPDATE OF '+lockTarget+' SKIP LOCKED' : ''}
  )`;
}

export function fairQueueTurnCtes(queue:LaneQueue) {
  const {owners,ownerColumn,positionColumn,advance,lane} = queue;
  const sameLane = lane ? `turn.lane=${lane} AND ` : '';
  return `${fairQueueNextCte('next',queue)}, dispatched AS (
    UPDATE ${owners} turn SET ${positionColumn}=${advance} FROM next
    WHERE ${sameLane}turn.${ownerColumn}=next.queue_owner_id RETURNING turn.${ownerColumn} AS owner_id
  )`;
}

export async function takeFairQueueTurn(client:PoolClient,table:string,lane:string,ready:string,values:unknown[] = []) {
  const ctes = fairQueueTurnCtes({
    owners:table,ownerColumn:'owner_id',positionColumn:'served_at',
    advance:'clock_timestamp()',lane:'$1',ready:`EXISTS (${ready})`,
  });
  const {rows:[turn]} = await client.query<{owner_id:string}>(
    `WITH ${ctes} SELECT owner_id FROM dispatched`,[lane,...values]);
  return turn?.owner_id;
}

type Connection = Pick<PoolClient, 'query'>;
type LeasedFairQueue = Readonly<{owners: string; jobs: string}>;
export type FairQueueClaim = {id: string; ownerId: string; lease: string};

export function fairQueueTables(owners: string, jobs: string): LeasedFairQueue {
  for (const name of [owners, jobs]) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw Error('Invalid fair queue table');
  }
  return {owners, jobs};
}

// Workers share a persisted round-robin order and one lease per owner. In a short
// statement lock the next ready owner, claim its oldest job, then release all SQL
// locks before starting I/O. A crashed worker yields the owner at lease expiry.
export async function claimFairQueue(client: Connection, queue: LeasedFairQueue, leaseMs: number) {
  const {rows: [claim]} = await client.query<FairQueueClaim>(
    `WITH candidate AS MATERIALIZED (
       SELECT owner.owner_id,job.id,job.ready_at,(job.ready_at<=statement_timestamp()) AS ready,
         gen_random_uuid() AS lease
       FROM ${queue.owners} owner
       LEFT JOIN LATERAL (SELECT id,ready_at FROM ${queue.jobs} WHERE owner_id=owner.owner_id
         ORDER BY ready_at,id LIMIT 1) job ON true
       WHERE owner.next_ready_at<'infinity' AND owner.next_ready_at<=statement_timestamp() AND owner.lease_until<=statement_timestamp()
       ORDER BY owner.last_served_at NULLS FIRST,owner.owner_id
       LIMIT 1 FOR NO KEY UPDATE OF owner SKIP LOCKED
     ), claimed AS (
       UPDATE ${queue.owners} owner SET
         next_ready_at=coalesce(candidate.ready_at,'infinity'),
         last_served_at=CASE WHEN candidate.ready THEN clock_timestamp() ELSE owner.last_served_at END,
         lease=CASE WHEN candidate.ready THEN candidate.lease END,
         lease_until=CASE WHEN candidate.ready THEN clock_timestamp()+$1::int * interval '1 millisecond' ELSE '-infinity' END
       FROM candidate WHERE owner.owner_id=candidate.owner_id
       RETURNING candidate.id,owner.owner_id AS "ownerId",owner.lease
     )
     SELECT * FROM claimed WHERE lease IS NOT NULL`, [leaseMs],
  );
  return claim;
}

// A deleted job can leave an early readiness marker. The claim repairs it while
// holding the owner lock, and future-only or empty owners stay off the hot path.
export async function markFairQueueReady(client: Connection, queue: LeasedFairQueue, ownerId: string) {
  await client.query(`UPDATE ${queue.owners} SET next_ready_at=least(next_ready_at,statement_timestamp()) WHERE owner_id=$1`, [ownerId]);
}

export async function fairQueueLeaseCanStart(client: Connection, queue: LeasedFairQueue, claim: FairQueueClaim, durationMs: number) {
  const {rowCount} = await client.query(
    `SELECT 1 FROM ${queue.owners} WHERE owner_id=$1 AND lease=$2
      AND lease_until>clock_timestamp()+$3::int * interval '1 millisecond'`, [claim.ownerId, claim.lease, durationMs]);
  return rowCount === 1;
}

// A fencing check must be in the same transaction as completion, retry, or cancellation.
export async function lockFairQueueLease(client: Connection, queue: LeasedFairQueue, claim: FairQueueClaim) {
  const {rowCount} = await client.query(
    `SELECT 1 FROM ${queue.owners} WHERE owner_id=$1 AND lease=$2 AND lease_until>statement_timestamp() FOR NO KEY UPDATE`,
    [claim.ownerId, claim.lease],
  );
  return rowCount === 1;
}

export async function releaseFairQueueLease(client: Connection, queue: LeasedFairQueue, claim: FairQueueClaim) {
  await client.query(`UPDATE ${queue.owners} SET lease=NULL,lease_until='-infinity',next_ready_at=coalesce(
      (SELECT ready_at FROM ${queue.jobs} WHERE owner_id=$1 ORDER BY ready_at,id LIMIT 1),'infinity')
    WHERE owner_id=$1 AND lease=$2`,
    [claim.ownerId, claim.lease]);
}

type Owners = {table:string;lastServed:string;ready:string};

// Call inside the claim transaction. The owner lock covers its running-job check
// and lease update across replicas. A continuously ready owner takes one turn.
export async function claimFairOwner<T extends QueryResultRow>(client:PoolClient,{table,lastServed,ready}:Owners) {
  const {rows:[owner]}=await client.query<T>(`
    SELECT owner.* FROM ${table} owner WHERE ${ready}
    ORDER BY owner.${lastServed} NULLS FIRST,owner.id LIMIT 1 FOR UPDATE OF owner SKIP LOCKED`);
  return owner;
}
