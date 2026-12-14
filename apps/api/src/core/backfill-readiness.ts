import {AsyncLocalStorage} from 'node:async_hooks';

const snapshot = new AsyncLocalStorage<ReadonlySet<string>>();
const scopes = new AsyncLocalStorage<{ready: ReadonlySet<string>}>();
const application = {ready: new Set<string>() as ReadonlySet<string>};
const scope = () => scopes.getStore() ?? application;

export function observeCompletedBackfill(name: string) {
  const state = scope();
  if (!state.ready.has(name)) state.ready = new Set([...state.ready, name]);
}

export function backfillReady(name: string) {
  return (snapshot.getStore() ?? scope().ready).has(name);
}

// Read the cursor in the same PostgreSQL snapshot as the derived columns.
export function backfillTailSql(name: string, key: string) {
  return `${key}>=coalesce((SELECT last_id FROM core_backfills WHERE name='${name.replaceAll("'", "''")}'),
    '00000000-0000-0000-0000-000000000000'::uuid)`;
}

// A transaction with an older PostgreSQL snapshot must keep its original read path.
export function withBackfillSnapshot<T>(work: () => T): T {
  return snapshot.getStore() ? work() : snapshot.run(scope().ready, work);
}

// Test servers can run several unrelated databases in one process.
export function isolateBackfillReadiness() {
  const state = {ready: new Set<string>() as ReadonlySet<string>};
  scopes.enterWith(state);
  return state;
}

// A test that reopens a backfill under a running server makes it read the pending path again, as a restart would.
export function forgetCompletedBackfills(state: {ready: ReadonlySet<string>}, names: readonly string[]) {
  state.ready = new Set([...state.ready].filter(name => !names.includes(name)));
}
