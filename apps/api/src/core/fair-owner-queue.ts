import type {PoolClient} from 'pg';

export type QueueOwnerClaim = {owner_id:string; lease:string; lease_until:Date};

export function fairOwnerQueue(table:string,leaseSeconds:number) {
  if (!/^[a-z][a-z0-9_]*$/.test(table)) throw Error('Invalid queue owner table');
  return {
    async claim(client:Pick<PoolClient,'query'>) {
      // A ready owner goes behind other ready owners after each turn. The
      // lease maintains a single turn per owner across worker processes.
      const {rows:[claim]} = await client.query<QueueOwnerClaim>(`
        WITH next AS (
          SELECT owner_id FROM ${table}
          WHERE ready_at<>'infinity' AND ready_at<=statement_timestamp() AND lease_until<=statement_timestamp()
          ORDER BY last_served_at,owner_id LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE ${table} q SET lease=gen_random_uuid(),last_served_at=clock_timestamp(),
          lease_until=statement_timestamp()+$1*interval '1 second'
        FROM next WHERE q.owner_id=next.owner_id RETURNING q.owner_id,q.lease,q.lease_until`,[leaseSeconds]);
      return claim;
    },
    async owns(client:PoolClient,claim:QueueOwnerClaim) {
      const {rowCount} = await client.query(
        `SELECT 1 FROM ${table} WHERE owner_id=$1 AND lease=$2 AND lease_until>statement_timestamp() FOR UPDATE`,
        [claim.owner_id,claim.lease],
      );
      return Boolean(rowCount);
    },
  };
}
