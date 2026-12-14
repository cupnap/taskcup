import type { DomainEvent } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { Database, Transaction } from './database';
import {capturePermissionReads, permissionChangeMatcher} from './permission-reads';
import {withWorkerSavepoint} from './issue-transfer';

type Query = Pick<PoolClient, 'query'>;
export type PermissionWorkMode = 'snapshot' | 'locked';

// Kept as the exact statement text: lock probes and tests wait for it by name.
const sharedPermissionLock = 'SELECT pg_advisory_xact_lock_shared(740301)';

class PermissionsChanged extends Error {
  readonly code = '40001';
  constructor() {
    super('Permissions changed while the work was prepared');
  }
}

export function permissionsChanged(error: unknown) {
  return error instanceof PermissionsChanged;
}

export async function readPermissionEpoch(client: Query) {
  const { rows: [row] } = await client.query<{ epoch: string }>('SELECT epoch::text AS epoch FROM permission_change_epoch');
  return row!.epoch;
}

async function lockPermissionEpoch(client: Query, mode: 'wait' | 'nowait' = 'wait') {
  const {rows:[current]} = await client.query<{epoch:string}>(
    'SELECT epoch::text AS epoch FROM permission_change_epoch FOR SHARE' + (mode==='nowait' ? ' NOWAIT' : ''));
  return current!.epoch;
}

async function trySharedPermissionLock(client: Query) {
  const {rows:[result]} = await client.query<{locked:boolean}>('SELECT pg_try_advisory_xact_lock_shared(740301) AS locked');
  return result?.locked;
}

// Recheck under both fences when the work can validate its admission again at commit.
export async function lockPermissionSnapshot(client: Query, mode: 'wait' | 'nowait' = 'wait') {
  if (mode==='wait') await client.query(sharedPermissionLock);
  else if (!await trySharedPermissionLock(client)) throw new PermissionsChanged();
  return lockPermissionEpoch(client,mode);
}

// Unscoped writers advance the compatibility epoch under the exclusive lock.
export async function advancePermissionEpoch(client: Query) {
  await client.query('SELECT mark_permission_change()');
}

export const changedPermissionScopes = 'SELECT kind,subject,target FROM permission_scope_changes WHERE epoch>$1';

export const changedIssueSecurity = `SELECT 1 FROM unnest($1::uuid[]) watched(id)
  LEFT JOIN LATERAL (
    SELECT id,security_scope_xid FROM issues WHERE id=watched.id LIMIT 1
  ) issue ON true
  WHERE issue.id IS NULL OR issue.security_scope_xid=pg_current_xact_id_if_assigned()
    OR NOT pg_visible_in_snapshot(issue.security_scope_xid,$2::pg_snapshot)
  LIMIT 1`;

export async function withScopedPermissionSnapshot<T>(client: Query, work: (epoch: string) => Promise<T>) {
  const {rows:[start]} = await client.query<{epoch:string;snapshot:string}>(
    'SELECT epoch::text AS epoch,pg_current_snapshot()::text AS snapshot FROM permission_change_epoch');
  const {epoch,snapshot} = start!;
  const {value, reads} = await capturePermissionReads(client, () => work(epoch));
  const affects = await permissionChangeMatcher(client, reads);

  // Wait once for a writer already in progress. A committed, unrelated change
  // does not invalidate this attempt. Direct writers share the epoch fence.
  if (await lockPermissionSnapshot(client) === epoch) return value;
  if (!affects) throw new PermissionsChanged();
  const {rows} = await client.query<{kind: string; subject: string; target: string}>(changedPermissionScopes, [epoch]);
  if (rows.some(row => row.kind !== 'issue-security' && affects(row))) throw new PermissionsChanged();
  if (reads.issues.size && rows.some(row => row.kind === 'issue-security')) {
    // At the fence only look up issues read by this attempt. A newer writer
    // invalidates the attempt even if the security level was changed back.
    const changed = await client.query(changedIssueSecurity, [[...reads.issues],snapshot]);
    if (changed.rowCount) throw new PermissionsChanged();
  }
  return value;
}

// Work that grows with the number of people reads permissions without the shared lock and takes
// it only to commit. A change that committed after the epoch was read invalidates the work (40001).
export async function guardPermissions(client: Query, mode: PermissionWorkMode) {
  if (mode === 'locked') {
    await client.query(sharedPermissionLock);
    return { epoch: await readPermissionEpoch(client), confirm: async () => undefined };
  }
  const epoch = await readPermissionEpoch(client);
  return {
    epoch,
    // A change in progress (holding the exclusive lock) also invalidates the work, whatever it does to
    // the epoch: wait for it to finish, then retry.
    async confirm() {
      if (!await trySharedPermissionLock(client)) {
        await client.query(sharedPermissionLock);
        throw new PermissionsChanged();
      }
      // Direct SQL writers are fenced by the epoch row through commit.
      if (await lockPermissionEpoch(client) !== epoch) throw new PermissionsChanged();
    },
  };
}

// A conflicting writer invalidates the portion. Retry from a fresh snapshot;
// the transfer scheduler handles further contention without holding the permission lock.
export async function withPermissionSnapshot<T>(db: Database, tx: Transaction, work: (tx: Transaction) => Promise<T>) {
  const {client} = tx;
  const retry = Symbol('permission snapshot retry');
  for (let attemptNumber=0; ; attemptNumber++) {
    const events: DomainEvent[] = [];
    const attempt: Transaction = {...tx,publish: (event) => {events.push(event);}};
    const value = await withWorkerSavepoint<T | typeof retry>(client,
      () => withScopedPermissionSnapshot(client, () => db.withEventSink(attempt, () => work(attempt))), error => {
      if (!permissionsChanged(error) || attemptNumber===1) throw error;
      return retry;
    });
    if (value === retry) continue;
    for (const event of events) tx.publish(event);
    return value;
  }
}
