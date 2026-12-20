import {fairQueueCtes, fairQueueDispatch} from './fair-queue';
import {Logger} from '@nestjs/common';
import {ZodError} from 'zod';
import type {PoolClient,QueryResultRow} from 'pg';
import {ApiError} from './errors';
import type {DomainEvent} from '@taskcup/shared';
import {refreshStaleStatistics} from './table-statistics';
import {TransferWorker} from './transfer-worker';
import {TransactionDeadlineExceeded, type Database, type Transaction} from './database';

type TransferJob<Move> = {
  id: string; actor_id: string; event: DomainEvent; moves: Move[]; step: number; cursor: string | null; transfer_version: string;
};

// A portion may keep its cursor when it advances work inside one item.
type TransferBatch = string[] | {ids: string[]; processed: number; hasMore?: boolean; cursor?: string | null; failed?: string};
export type TransferFailure = {sqlState?: string; inputCode?: string; inputStatus?: number};
export const transferBudgetExceeded = (sqlState?: string) => sqlState === '57014' || sqlState === '25P04';
type FairIssueTransfer = {
  owners: string;
  dispatchSequence: string;
  ownerColumn?: string;
  ownerKey?: string;
  queueOrder?: string;
};
type TransferOptions<Move> = {
  table: string;
  // Every table the job rewrites: their statistics are refreshed between portions.
  touches: readonly string[];
  lock: string | null;
  errorCode: string;
  batchSize?: number;
  batchIntervalMs?: number;
  transactionTimeoutMs?: number;
  publishOnCompletion?: boolean;
  retryForever?: boolean;
  fairness?: FairIssueTransfer;
  moveBatch: (tx: Transaction, job: TransferJob<Move>, move: Move, size: number) => Promise<TransferBatch>;
  finish?: (tx: Transaction, job: TransferJob<Move>) => Promise<void | 'requeue'>;
  permanentFailure?: (failure: TransferFailure) => string | undefined;
  // Runs after a failed portion is rescheduled, in the same transaction.
  failed?: (client: PoolClient, job: TransferJob<Move>, failure: TransferFailure) => Promise<void>;
};

// Both the data and its cursor commit together. The per-table cluster lock
// covers one batch, so a different replica can resume after a crash.
export class IssueTransferWorker<Move> extends TransferWorker {
  private static readonly declared = new Set<string>();
  // Tables declared by every transfer job created so far, for the test that each one exists.
  static touchedTables() {
    return [...IssueTransferWorker.declared].sort();
  }

  constructor(private readonly database: Database, private readonly options: TransferOptions<Move>) {
    super({busyMs: options.batchIntervalMs ?? 5, idleMs: 250, retryMs: 1000, maxIdleMs: 5000,
      wakeOn: {db: database, queue: options.table}});
    for (const table of options.touches) IssueTransferWorker.declared.add(table);
  }

  protected transferFailed() {
    Logger.warn('Issue transfer iteration failed for ' + this.options.table, IssueTransferWorker.name);
  }

  protected async transferBatch() {
    const {table, lock, fairness} = this.options;
    let claimed: TransferJob<Move> | undefined;
    const moved = await withReadyIssueTransfer(this.database,table,lock,async tx => {
      claimed = undefined;
      const {client} = tx;
      const job = fairness ? await claimFairIssueTransfer<TransferJob<Move>>(client, table, fairness) :
        (await client.query<TransferJob<Move>>(
        `SELECT id,actor_id,event,moves,step,cursor,xmin::text AS transfer_version FROM ${table} WHERE ${readyIssueTransfer}
           ORDER BY created_at,id LIMIT 1 FOR UPDATE`,
      )).rows[0];
      if (!job) return false;
      claimed = job;
      const attempt = await attemptIssueTransfer(
        this.database,tx,attemptTx => this.advance(attemptTx,job),{lockMs:300,statementMs:2500},
      );
      if (attempt.ok) attempt.events.forEach(event => tx.publish(event));
      else await this.reschedule(client,job,attempt);
      return true;
    }, true, false, 'TRUE', this.options.transactionTimeoutMs, this.limitIdle).catch(async (error: unknown) => {
      const job = claimed;
      if (!(error instanceof TransactionDeadlineExceeded) || !job) throw error;
      // PostgreSQL rolled back the entire claim along with the work. Reclaim
      // this exact job revision to persist both its backoff and owner turn.
      return this.database.transaction(async ({client}) => {
        if (lock !== null) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[lock]);
        const {rows:[current]} = await client.query<Record<string,string>>(
          `SELECT * FROM ${table} WHERE id=$1 AND xmin::text=$2 AND ${activeIssueTransfer} FOR UPDATE`,
          [job.id,job.transfer_version]);
        if (!current) return false;
        if (fairness) await client.query(fairQueueDispatch({...fairness,ownerColumn:fairness.ownerKey ?? 'actor_id'},'$1'),
          [current[fairness.ownerColumn ?? 'actor_id']]);
        await this.reschedule(client,job,{sqlState:'25P04'});
        return true;
      });
    });
    if (moved) await refreshStaleStatistics(this.database.pool, this.options.touches).catch((error: unknown) =>
      Logger.warn('Statistics refresh failed for ' + table + ': ' + String(error), IssueTransferWorker.name));
    return moved;
  }

  private async reschedule(client: PoolClient, job: TransferJob<Move>, failure: TransferFailure) {
    const {table,errorCode,retryForever,failed,permanentFailure} = this.options;
    const permanentCode = permanentFailure?.(failure);
    const {rows: [retry]} = await retryIssueTransfer(client,table,job.id,30,{
      attempt:retryForever ? undefined : 7,errorCode:permanentCode ?? errorCode,terminal:permanentCode !== undefined,
    });
    if (retryForever && retry && (retry.attempts === 1 || retry.attempts % 8 === 0))
      Logger.warn({jobId:job.id,attempts:retry.attempts,errorCode,sqlState:failure.sqlState,inputCode:failure.inputCode},
        IssueTransferWorker.name);
    await failed?.(client,job,failure);
  }

  private async advance(tx: Transaction, job: TransferJob<Move>) {
    const {table, moveBatch, finish} = this.options;
    const move = job.moves[job.step];
    if (!move) {
      if (await finish?.(tx, job) === 'requeue') return;
      await tx.client.query(`UPDATE ${table} SET state='completed',error_code=NULL WHERE id=$1`, [job.id]);
      if (this.options.publishOnCompletion !== false) tx.publish(job.event);
      return;
    }
    const size = this.options.batchSize ?? 500;
    const batch = await moveBatch(tx, job, move, size);
    if (!Array.isArray(batch) && batch.failed) {
      await tx.client.query(`UPDATE ${table} SET state='failed',error_code=$2 WHERE id=$1`, [job.id,batch.failed]);
      return;
    }
    const {ids,processed,cursor} = Array.isArray(batch) ? {ids:batch,processed:batch.length,cursor:undefined} : batch;
    const more = (!Array.isArray(batch) ? batch.hasMore : undefined) ?? ids.length >= size;
    await tx.client.query(
      `UPDATE ${table} SET state='running',processed=processed+$2,
         step=step+$3,cursor=$4,attempts=0,error_code=NULL WHERE id=$1`,
      [job.id, processed, Number(!more), more ? (cursor === undefined ? ids.at(-1) : cursor) : null],
    );
  }
}

export const activeIssueTransfer = "state IN ('queued','running')";
export const readyIssueTransfer = activeIssueTransfer + ' AND ready_at<=now()';
export const issueTransferBackoff = 'power(2,least(attempts,30))';

async function claimFairIssueTransfer<Job extends QueryResultRow>(client: PoolClient, table: string, fairness: FairIssueTransfer) {
  const {owners, dispatchSequence, ownerColumn = 'actor_id', ownerKey = 'actor_id', queueOrder = 'created_at'} = fairness;
  const {rows:[job]} = await client.query<Job>(`WITH ${fairQueueCtes({
    table, owners, dispatchSequence, ownerColumn:ownerKey, jobOwnerColumn:ownerColumn,
    jobColumns:'j.*,j.xmin::text AS transfer_version', ready:'j.'+readyIssueTransfer,
    orderBy:'j.'+queueOrder+',j.id',skipLockedOwner:true,
  })} SELECT * FROM next`);
  return job;
}

// A null lock leaves exclusion to the claim itself, e.g. a fair queue that skips locked owners,
// so that replicas advance different owners at the same time.
export async function withReadyIssueTransfer(
  db: Database, table: string, lock: string | null, work: (tx: Transaction) => Promise<boolean>, checkReady = true,
  repeatableRead = false, extraFilter = 'TRUE', timeoutMs?: number, onPending?: (delay: number) => void,
) {
  if (checkReady && onPending) {
    const {rows: [next]} = await db.pool.query<{wait_ms: number}>(
      `SELECT greatest(0,ceil((extract(epoch FROM ready_at)-extract(epoch FROM now()))*1000))::double precision AS wait_ms
       FROM ${table} j WHERE ${activeIssueTransfer} AND (${extraFilter}) ORDER BY ready_at LIMIT 1`);
    if (!next) return false;
    onPending(next.wait_ms);
    if (next.wait_ms > 0) return false;
  } else if (checkReady &&
    !(await db.pool.query(`SELECT 1 FROM ${table} j WHERE ${readyIssueTransfer} AND (${extraFilter}) LIMIT 1`)).rowCount) {
    return false;
  }
  return db.transaction(async tx => {
    if (lock === null) return work(tx);
    const {rows:[claim]} = await tx.client.query<{locked:boolean}>(
      'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked',[lock],
    );
    return claim?.locked ? work(tx) : false;
  }, {repeatableRead,timeoutMs});
}

type Attempt<T> =
  | {ok:true; value:T; events: DomainEvent[]}
  | {ok:false; sqlState?:string; inputCode?:string; inputStatus?:number};

export function setWorkerTimeouts(client: PoolClient, lockMs: number, statementMs?: number) {
  return statementMs === undefined
    ? client.query("SELECT set_config('lock_timeout',$1,true)", [String(lockMs)])
    : client.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$2,true)",
      [String(lockMs),String(statementMs)]);
}

export async function withWorkerSavepoint<T>(client: PoolClient, work: () => Promise<T>, recover?: (error: unknown) => T) {
  await client.query('SAVEPOINT issue_transfer_attempt');
  const release = () => client.query('RELEASE SAVEPOINT issue_transfer_attempt');
  let value: T;
  try {
    value = await work();
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT issue_transfer_attempt');
    await release();
    if (recover) return recover(error);
    throw error;
  }
  await release();
  return value;
}

// Does the work only to learn what comes of it: nothing it wrote stays.
export async function rehearse<T>(client: PoolClient, work: () => Promise<T>) {
  await client.query('SAVEPOINT rehearsal');
  try {
    return await work();
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT rehearsal; RELEASE SAVEPOINT rehearsal');
  }
}

export async function attemptIssueTransfer<T>(
  db: Database, tx: Transaction, work: (tx: Transaction) => Promise<T>,
  timeouts: {lockMs:number;statementMs:number},
): Promise<Attempt<T>> {
  const {client} = tx;
  const events: DomainEvent[] = [];
  const attemptTx: Transaction = {...tx,publish:event => events.push(event)};
  return withWorkerSavepoint<Attempt<T>>(client, async () => {
    await setWorkerTimeouts(client,timeouts.lockMs,timeouts.statementMs);
    const value = await db.withEventSink(attemptTx,() => work(attemptTx));
    return {ok:true,value,events};
  }, error => {
    const sqlState = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code : undefined;
    const inputCode = error instanceof ZodError ? 'INVALID_INPUT' :
      error instanceof ApiError && error.getStatus() < 500
        ? (error.getResponse() as {error:{code:string}}).error.code : undefined;
    return {ok:false,sqlState,inputCode,
      ...(inputCode && error instanceof ApiError && {inputStatus:error.getStatus()}),
    };
  });
}

// A terminal failure stops the job at once; any other failure backs off until the attempt limit.
export function retryIssueTransfer(
  client: Pick<PoolClient,'query'>, table: string, id: string, maxDelay: number,
  failure?: {attempt?:number;errorCode:string;terminal?:boolean},
) {
  return client.query<{attempts:number}>(
    `UPDATE ${table} SET attempts=least(attempts::bigint+1,2147483647)::int,
       state=${failure ? "CASE WHEN $5::boolean OR attempts>=$3 THEN 'failed' ELSE 'running' END" : "'running',updated_at=clock_timestamp()"},
       ready_at=clock_timestamp()+least($2,${issueTransferBackoff})*interval '1 second'
       ${failure ? ',error_code=$4' : ''} WHERE id=$1 RETURNING attempts`,
    failure ? [id,maxDelay,failure.attempt ?? null,failure.errorCode,failure.terminal ?? false] : [id,maxDelay],
  );
}
