import {Inject, Injectable, Logger} from '@nestjs/common';
import {DatabaseError, type Pool, type PoolClient} from 'pg';
import {Database} from './database';
import {isTransactionTimeout} from './errors';
import {setWorkerTimeouts, withWorkerSavepoint} from './issue-transfer';
import {observeCompletedBackfill} from './backfill-readiness';
import {finalizeBackfillConstraint, type ConstraintBackfill} from './backfill-constraints';
import {refreshStaleStatistics} from './table-statistics';
import {maintenanceTransaction} from './transaction-settings';
import {TransferWorker} from './transfer-worker';

// A migration that adds derived columns or tables changes only the schema and inserts its row into
// core_backfills: `INSERT INTO core_backfills(name,completed_at) SELECT '<name>',
// CASE WHEN EXISTS (SELECT FROM <source>) THEN NULL ELSE now() END`. Its module registers the fill
// below, and readers use the new data only after backfillReady(name); until then they keep the old path.
export type Backfill = {
  name: string;
  // Tables the fill rewrites: their statistics are refreshed between portions.
  touches: readonly string[];
  // The portion may also lock issue rows while copying them to another table.
  locksIssues?: true;
  requires?: string;
  portion?: number;
  // Fills the rows after the cursor in id order and returns the last id it handled. A shorter portion
  // than requested completes the backfill. Concurrent writes must stay correct, for example by locking
  // the source rows FOR SHARE while copying them.
  fill: (client: PoolClient, after: string | null, size: number, afterSubId: string | null) =>
    Promise<{lastId: string | null; lastSubId?: string; count: number}>;
};

export const compactIssueRowsBackfill = 'query.compact_issue_rows';

const registered = new Map<string, Backfill>();
type PortionSize = {size: number; successes: number};
const portionsBeforeGrowth = 3;

export function registerBackfill(backfill: Backfill) {
  if (registered.has(backfill.name)) throw new Error('Backfill already registered: ' + backfill.name);
  registered.set(backfill.name, backfill);
}

export {backfillReady} from './backfill-readiness';

export function registeredBackfills() {
  return [...registered.keys()];
}

export const backfillWork = 'core_backfills';

@Injectable()
export class Backfills extends TransferWorker {
  private readonly portionSizes = new Map<string, PortionSize>();

  constructor(@Inject(Database) private readonly db: Database) {
    super({busyMs: 5, idleMs: 1000, maxIdleMs: 5000, retryMs: 2000, wakeOn: {db, queue: backfillWork}});
  }

  async onApplicationBootstrap() {
    const {rows} = await this.db.pool.query<{name: string}>(
      'SELECT name FROM core_backfills WHERE name=ANY($1::text[]) AND completed_at IS NOT NULL', [registeredBackfills()],
    );
    for (const {name} of rows) observeCompletedBackfill(name);
    super.onApplicationBootstrap();
  }

  protected transferFailed() {
    Logger.warn('Background backfill iteration failed', Backfills.name);
  }

  protected transferBatch() {
    return fillPortion(this.db.pool, this.portionSizes, this.limitIdle);
  }

  // Reads which backfills are complete and fills one portion of the first pending one.
  step() {
    return fillPortion(this.db.pool, this.portionSizes);
  }
}

// Fills one portion of the first pending backfill whose prerequisite has completed, or finalizes a
// pending schema constraint once the backfill it waits for is done.
async function fillPortion(pool: Pool, portionSizes: Map<string, PortionSize>, onIncomplete?: (delay: number) => void) {
  const names = [...registered.keys()];
  const {rows} = await pool.query<{
    name: string; completed: boolean; schema_job: boolean; waits_for: string | null; due: boolean;
  }>(
    `SELECT name,completed_at IS NOT NULL AS completed,constraint_relation IS NOT NULL AS schema_job,waits_for,
       schema_retry_at<=now() AS due
     FROM core_backfills WHERE name=ANY($1::text[]) OR constraint_relation IS NOT NULL
     ORDER BY schema_job,name`, [names],
  );
  const completed = new Set(rows.filter(row => row.completed).map(row => row.name));
  if (rows.some(row => !row.completed)) onIncomplete?.(1000);
  for (const name of completed) if (registered.has(name)) observeCompletedBackfill(name);
  const pending = rows.find(row => {
    const required = row.waits_for ?? registered.get(row.name)?.requires;
    return row.due && !row.completed && (!required || completed.has(required));
  });
  if (!pending) return false;
  if (pending.schema_job) return finalizeConstraint(pool, pending.name);
  const backfill = registered.get(pending.name)!;
  const maximum = backfill.portion ?? 500;
  const portion = portionSizes.get(backfill.name) ?? {size:maximum,successes:0};
  const {size} = portion;
  const locksIssues = backfill.locksIssues || backfill.touches.includes('issues');
  const timeout = locksIssues ? '500ms' : '3s';
  let attemptedAt: string | undefined;
  let moved: boolean;
  try {
    moved = await maintenanceTransaction(pool, async client => {
      // One replica fills a backfill at a time; the others skip it until the portion commits.
      const {rows: [job]} = await client.query<{last_id: string | null; last_sub_id: string | null; updated_at: string}>(
        `SELECT last_id,last_sub_id,updated_at::text FROM core_backfills
         WHERE name=$1 AND completed_at IS NULL AND schema_retry_at<=now() FOR UPDATE SKIP LOCKED`, [backfill.name],
      );
      if (!job) return false;
      attemptedAt = job.updated_at;
      if (locksIssues) await setWorkerTimeouts(client,150);
      else await setWorkerTimeouts(client,300,2500);
      const {lastId, lastSubId, count} = await backfill.fill(client, job.last_id, size, job.last_sub_id);
      await client.query(
        `UPDATE core_backfills SET last_id=coalesce($2,last_id),last_sub_id=coalesce($4,last_sub_id),
           updated_at=clock_timestamp(),schema_retry_at='-infinity',schema_failures=0,
           completed_at=CASE WHEN $3::boolean THEN now() END WHERE name=$1`,
        [backfill.name, lastId, count < size, lastSubId ?? null],
      );
      return true;
    }, {active:timeout,idle:timeout});
  } catch (error) {
    if (!attemptedAt) throw error;
    if (!portionTimedOut(error)) {
      // A portion that fails the same way every time must not hold the jobs after it.
      Logger.warn({event:'backfill_portion_failed',job:backfill.name,
        code:error instanceof DatabaseError ? error.code : undefined},Backfills.name);
      await deferPortion(pool,backfill.name,attemptedAt,false);
      return true;
    }
    portionSizes.set(backfill.name,{size:Math.max(1,Math.floor(size/2)),successes:0});
    if (size === 1) await deferPortion(pool,backfill.name,attemptedAt);
    return true;
  }
  if (!moved) return false;
  if (size < maximum) {
    const successes = portion.successes + 1;
    if (successes < portionsBeforeGrowth) portionSizes.set(backfill.name,{size,successes});
    else portionSizes.set(backfill.name,{size:Math.min(maximum,size*2),successes:0});
  }
  await refreshStaleStatistics(pool, backfill.touches).catch(() =>
    Logger.warn({event:'backfill_statistics_failed',job:backfill.name},Backfills.name));
  return true;
}

function portionTimedOut(error: unknown) {
  return isTransactionTimeout(error) ||
    (error instanceof DatabaseError && (error.code === '57014' || error.code === '55P03'));
}

async function deferPortion(pool:Pool,name:string,attemptedAt:string,timedOut = true) {
  // The portion already rolled back. Preserve its cursor and leave dependent jobs pending.
  // Another replica may have committed progress while the timed-out connection was closing.
  const {rowCount} = await pool.query(
    `UPDATE core_backfills SET updated_at=clock_timestamp(),schema_failures=least(10,schema_failures+1),
       schema_retry_at=clock_timestamp()+least(60,1 << least(schema_failures,6))*interval '1 second'
     WHERE name=(SELECT name FROM core_backfills WHERE name=$1 AND completed_at IS NULL
       AND updated_at=$2::timestamptz FOR UPDATE SKIP LOCKED)`,[name,attemptedAt],
  );
  if (rowCount && timedOut) Logger.warn({event:'backfill_portion_deferred',job:name},Backfills.name);
}

const retryableSchemaErrors = new Set(['55P03', '40P01', '42P01', '42704', '57014', '23503', '23514']);
const schemaFailureLimit = 10;
const conflictingConstraint = new Error('Conflicting backfill constraint');

async function finalizeConstraint(pool: Pool, name: string) {
  return maintenanceTransaction(pool, async client => {
    const {rows: [job]} = await client.query<ConstraintBackfill & {schema_failures: number}>(
      `SELECT constraint_relation::oid AS constraint_relation,constraint_name,required_column,schema_failures
       FROM core_backfills WHERE name=$1 AND completed_at IS NULL AND schema_retry_at<=now()
       FOR UPDATE SKIP LOCKED`, [name],
    );
    if (!job) return false;
    const lockWait = Math.min(225, 75 * 2 ** job.schema_failures);
    await setWorkerTimeouts(client,lockWait,14 * 60_000);
    // Hold the queue row across a failed DDL attempt so a second replica
    // respects the same backoff. The savepoint releases any DDL locks.
    let retryCode: string | undefined;
    try {
      return await withWorkerSavepoint(client, async () => {
        const stage = await finalizeBackfillConstraint(client,job);
        if (stage === 'conflicting') throw conflictingConstraint;
        if (stage === 'missing')
          Logger.warn({event:'schema_backfill_skipped',job:name,reason:'missing'}, Backfills.name);
        await client.query(
          `UPDATE core_backfills SET updated_at=now(),schema_failures=0,schema_retry_at='-infinity',
             completed_at=CASE WHEN $2 THEN now() END WHERE name=$1`,
          [name, stage !== 'advanced'],
        );
        return true;
      });
    } catch (error) {
      if (error !== conflictingConstraint) {
        if (!(error instanceof DatabaseError) || !error.code || !retryableSchemaErrors.has(error.code)) throw error;
        retryCode = error.code;
      }
    }
    const failures = Math.min(job.schema_failures + 1, schemaFailureLimit);
    const delay = Math.min(20_000, 200 * 2 ** (failures - 1)) + Math.floor(Math.random() * 100);
    await client.query(
      `UPDATE core_backfills SET updated_at=clock_timestamp(),schema_failures=$2,
         schema_retry_at=clock_timestamp()+$3::int*interval '1 millisecond' WHERE name=$1`,
      [name, failures, delay],
    );
    if (job.schema_failures < schemaFailureLimit)
      Logger.warn({event:'schema_backfill_retry',job:name,retryAfterMs:delay,code:retryCode}, Backfills.name);
    return true;
  });
}

// Fills the pending registered backfills and schema constraints to completion, for an upgrade check that
// migrates a copy of earlier data and for tests that measure the filled state. A replica's worker may hold
// a portion meanwhile; the loop waits for it instead of returning early.
export async function settleBackfills(pool: Pool, deadline = performance.now() + 120_000) {
  const portionSizes = new Map<string, PortionSize>();
  for (;;) {
    const worked = await fillPortion(pool, portionSizes);
    const {rows: [pending]} = await pool.query<{count: number}>(
      `SELECT count(*)::int AS count FROM core_backfills
       WHERE (name=ANY($1::text[]) OR constraint_relation IS NOT NULL) AND completed_at IS NULL`,
      [registeredBackfills()],
    );
    if (!pending!.count) {
      await fillPortion(pool, portionSizes);
      return;
    }
    if (performance.now() > deadline) throw new Error('Background backfills did not complete in time');
    if (!worked) await new Promise(resolve => setTimeout(resolve, 20));
  }
}
