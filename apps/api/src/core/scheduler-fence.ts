import { AsyncLocalStorage } from 'node:async_hooks';
import type { PoolClient } from 'pg';

type Fence = {name:string; generation:string; signal:AbortSignal};
export const schedulerFence = new AsyncLocalStorage<Fence>();
export const expiredSchedulerLease = new Error('Scheduler lease expired');
const cleanupSignal = new AbortController().signal;

// An interrupted worker can settle its claim while its generation is still
// current in PostgreSQL. Only the local cancellation check is bypassed.
export async function withSchedulerLeaseCleanup(work: () => Promise<unknown>) {
  const fence = schedulerFence.getStore();
  if (!fence?.signal.aborted) return;
  try {
    await schedulerFence.run({...fence,signal:cleanupSignal},work);
  } catch (error) {
    if (error !== expiredSchedulerLease) throw error;
  }
}

export async function assertSchedulerLease(client: PoolClient, {name,generation,signal}: Fence) {
  if (signal.aborted) throw expiredSchedulerLease;
  // A takeover takes FOR UPDATE and waits for fenced writes to finish.
  // Renewals update only the expiry, which is compatible with FOR KEY SHARE.
  const found = await client.query(`SELECT 1 FROM scheduler_leases
    WHERE name=$1 AND generation=$2 AND expires_at>clock_timestamp() FOR KEY SHARE`,[name,generation]);
  if (!found.rowCount) throw expiredSchedulerLease;
}
