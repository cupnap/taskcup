import {Logger} from '@nestjs/common';
import type {DomainEvent} from '@taskcup/shared';
import {wakeWorkOnCommit, type Database, type Transaction} from './database';
import {ApiError} from './errors';
import {fairQueueCtes} from './fair-queue';
import {activeIssueTransfer,attemptIssueTransfer,readyIssueTransfer,retryIssueTransfer,withReadyIssueTransfer} from './issue-transfer';
import {TransferWorker} from './transfer-worker';

export type IssueTransferItemResult<T = unknown> =
  | {value: T; events: DomainEvent[]; errorCode?: never}
  | {errorCode: string; errorStatus?:number; sqlState?:string; events: []; value?: never};

type ItemJob = {id: string; actor_id: string; attempts: number};
type ItemQueueOptions = {
  table: string;
  owners: string;
  dispatchSequence: string;
  lock: string;
  quota: number;
  quotaCode: string;
  quotaMessage?: string;
  repeatableRead?: boolean;
  ownerColumn?: 'owner_key';
  retryStorageFailures?: boolean;
};

const attemptLimit = 6;

export class IssueItemTransferQueue {
  private wasBusy = false;

  constructor(private readonly db: Database, private readonly options: ItemQueueOptions) {}

  get wakeOn() {
    return {db: this.db, queue: this.options.table};
  }

  async admit(tx: Transaction, actorId: string) {
    const {table, owners, lock, quota, quotaCode} = this.options;
    await tx.client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[lock,actorId]);
    const {rows:[usage]} = await tx.client.query<{n:number}>(
      `SELECT count(*)::int AS n FROM ${table} WHERE actor_id=$1 AND ${activeIssueTransfer}`,[actorId],
    );
    if (usage!.n >= quota)
      throw new ApiError(429,quotaCode,this.options.quotaMessage ??
        `You can have up to ${quota} active bulk tasks. Wait for one to finish or cancel it.`);
    await tx.client.query(`INSERT INTO ${owners}(actor_id) VALUES($1) ON CONFLICT DO NOTHING`,[actorId]);
    wakeWorkOnCommit(tx.client,table);
  }

  async advance<Job extends ItemJob>(
    run: (tx: Transaction, job: Job) => Promise<unknown>,
    record: (tx: Transaction, job: Job, result: IssueTransferItemResult) => Promise<void>,
    extraFilter = 'TRUE',
    onPending?: (delay: number) => void,
  ) {
    const {table,owners,dispatchSequence,lock,ownerColumn = 'actor_id'} = this.options;
    this.wasBusy = await withReadyIssueTransfer(this.db,table,lock,async tx => {
      const {client} = tx;
      const {rows:[job]} = await client.query<Job>(
        `WITH ${fairQueueCtes({table,owners,dispatchSequence,ownerColumn,
          ready:`j.${readyIssueTransfer} AND (${extraFilter})`,orderBy:'j.updated_at,j.id'})} SELECT * FROM next`,
      );
      if (!job) return false;
      const result = await runIssueTransferItem(this.db,tx,itemTx => run(itemTx,job));
      const storageFailure = this.options.retryStorageFailures && result.errorCode !== undefined &&
        temporaryIssueStorageFailure(result.sqlState);
      if (!storageFailure && (!result.errorCode || !retryableItemCode(result.errorCode) || job.attempts + 1 >= attemptLimit)) {
        await record(tx,job,result);
      } else {
        await retryIssueTransfer(client, table, job.id, 15);
      }
      return true;
    },!this.wasBusy,this.options.repeatableRead,extraFilter,undefined,onPending);
    return this.wasBusy;
  }
}

export abstract class IssueItemTransferWorker<Job extends ItemJob> extends TransferWorker {
  protected constructor(private readonly queue: IssueItemTransferQueue) {
    super({busyMs:0,idleMs:250,retryMs:1000,maxIdleMs:5000,wakeOn:queue.wakeOn});
  }

  protected abstract runItem(tx: Transaction, job: Job): Promise<unknown>;
  protected abstract recordItem(tx: Transaction, job: Job, result: IssueTransferItemResult): Promise<void>;

  protected transferBatch() {
    return this.queue.advance<Job>(
      (tx,job) => this.runItem(tx,job),
      (tx,job,result) => this.recordItem(tx,job,result),
      'TRUE',
      this.limitIdle,
    );
  }

  protected transferFailed() {
    Logger.warn('Could not advance an issue transfer',this.constructor.name);
  }
}

const itemError = (code?: string) => {
  if (code === '55P03') return 'BULK_ITEM_LOCK_TIMEOUT';
  if (code === '57014') return 'BULK_ITEM_STATEMENT_TIMEOUT';
  return 'BULK_ITEM_FAILED';
};

function retryableItemCode(code: string) {
  return code === 'BULK_ITEM_LOCK_TIMEOUT' || code === 'BULK_ITEM_STATEMENT_TIMEOUT' || code === 'BULK_ITEM_FAILED';
}

export function temporaryIssueStorageFailure(code?:string) {
  return code !== undefined && /^(?:08...|40...|53...|58...|55P03|57014|57P0[123])$/.test(code);
}

export async function runIssueTransferItem<T>(
  db: Database, tx: Transaction, work: (tx: Transaction) => Promise<T>,
): Promise<IssueTransferItemResult<T>> {
  const attempt = await attemptIssueTransfer(db,tx,work,{lockMs:400,statementMs:4000});
  if (attempt.ok) return {value:attempt.value,events:attempt.events};
  return {errorCode:attempt.inputCode ?? itemError(attempt.sqlState),events:[], sqlState:attempt.sqlState,
    ...(attempt.inputStatus !== undefined && {errorStatus:attempt.inputStatus}),
  };
}
