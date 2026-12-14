import {
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  type OnApplicationShutdown,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import {enableProjectExtensionsSql} from './permission-rules';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withBackfillSnapshot } from './backfill-readiness';
import { isTransactionConflict, isTransactionTimeout } from './errors';
import { appendAudit, auditContext } from './audit';
import { requireLiveOAuthToken } from './token-admission';
import { Pool, type ClientBase, type PoolClient } from 'pg';
import { appendEvents, OutboxDispatcher, positiveInteger, timeoutMs } from './outbox';
import {
  readTransactionTimeouts,
  setTransactionTimeouts,
} from './transaction-settings';
import type { DomainEvent } from '@taskcup/shared';
import { DiagnosticJobs } from './diagnostics/jobs';
import {isPendingRegexCheck, TransactionRegexChecks} from './safe-regex';
import { databaseTransport } from './database-transport';
import { assertSchedulerLease, schedulerFence } from './scheduler-fence';

@Injectable()
export class EventBus extends OutboxDispatcher {
  constructor(@Optional() @Inject(DiagnosticJobs) jobs?: DiagnosticJobs) { super(jobs); }
}
export interface Transaction {
  client: PoolClient;
  publish(event: DomainEvent): void;
}
const expired = Error('Transaction timed out');

const workWakeups = new WeakMap<Pick<PoolClient, 'query'>, Set<string>>();
const workPools = new WeakMap<Pick<PoolClient, 'query'>, Database>();

// The work is visible to a local worker only once its enclosing transaction
// commits. Other replicas also discover it on their normal safety pass.
export function wakeWorkOnCommit(client: Pick<PoolClient, 'query'>, queue: string) {
  const wakeups = workWakeups.get(client);
  if (wakeups) wakeups.add(queue);
  else workPools.get(client)?.wakeWork(queue);
}

export class TransactionDeadlineExceeded extends ServiceUnavailableException {
  constructor() {
    super(expired.message);
  }
}

let databaseConnectionCheck: ((client: ClientBase) => Promise<void>) | undefined;
export function registerDatabaseConnectionCheck(check: (client: ClientBase) => Promise<void>) {
  databaseConnectionCheck = check;
  return () => { if (databaseConnectionCheck === check) databaseConnectionCheck = undefined; };
}
export async function checkDatabaseConnection(client: ClientBase) {
  if (!databaseConnectionCheck) return;
  await databaseConnectionCheck?.(client);
}

@Injectable()
export class Database
  implements OnApplicationBootstrap, OnModuleDestroy, OnApplicationShutdown
{
  private readonly current = new AsyncLocalStorage<Transaction>();
  private readonly workListeners = new Map<string, Set<() => void>>();
  private readonly transactionTimeoutMs = timeoutMs(
    'DATABASE_TRANSACTION_TIMEOUT_MS',
    10000,
  );
  readonly pool = new Pool({
    ...databaseTransport,
    connectionString: process.env.DATABASE_URL,
    max: positiveInteger('DATABASE_POOL_SIZE', 10),
    // Waiting for a connection is admission, bounded by the request's own deadline rather than a shorter fixed limit.
    connectionTimeoutMillis: this.transactionTimeoutMs,
    lock_timeout: 3000,
    statement_timeout: 15000,
    idle_in_transaction_session_timeout: this.transactionTimeoutMs,
    onConnect: async (client) => {
      await checkDatabaseConnection(client);
      // PostgreSQL enforces the limit even if the application cannot run its timer.
      await client.query("SELECT set_config('transaction_timeout',$1,false)," + enableProjectExtensionsSql, [
        String(this.transactionTimeoutMs),
      ]);
    },
  });
  constructor(@Inject(EventBus) private readonly events: EventBus) {
    workPools.set(this.pool, this);
    // The pool handles idle client errors. A borrower may release its client
    // after a disconnect even when it did not install its own error listener.
    this.pool.on('connect', (client: PoolClient) => {
      client.on('error', () => {
        if (client.listenerCount('error') === 1)
          Logger.warn('Database connection closed while checked out', 'Database');
      });
    });
    this.pool.on('error', (error: Error) =>
      Logger.warn(error.message, 'Database'),
    );
  }
  onApplicationBootstrap() {
    return this.events.start(this.pool);
  }

  get inTransaction() {
    return this.current.getStore() !== undefined;
  }

  onWork(queue: string, listener: () => void) {
    const listeners = this.workListeners.get(queue) ?? new Set<() => void>();
    this.workListeners.set(queue, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.workListeners.get(queue) === listeners)
        this.workListeners.delete(queue);
    };
  }

  wakeWork(queue: string) {
    for (const listener of this.workListeners.get(queue) ?? []) {
      try { listener(); }
      catch (error) { Logger.error(error, 'Database'); }
    }
  }

  async onModuleDestroy() {
    await this.events.stop();
  }

  // Reuse the active connection while a caller aggregates events from nested services.
  withEventSink<T>(tx: Transaction, work: () => Promise<T>): Promise<T> {
    if (tx.client !== this.current.getStore()?.client) throw new Error('Expected the active transaction');
    return this.current.run(tx, work);
  }

  async transaction<T>(work: (tx: Transaction) => Promise<T>, options: {repeatableRead?: boolean; timeoutMs?: number} = {}): Promise<T> {
    const outer = this.current.getStore();
    if (outer) return work(outer);
    const configuredTimeout = options.timeoutMs ?? this.transactionTimeoutMs;
    const timeoutMs = schedulerFence.getStore() ? Math.min(configuredTimeout, 8000) : configuredTimeout;
    const expiresAt = performance.now() + timeoutMs;
    const remaining = () => {
      const ms = Math.ceil(expiresAt - performance.now());
      if (ms <= 0) throw expired;
      return ms;
    };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(expired), timeoutMs);
      timer.unref();
    });
    const regex = new TransactionRegexChecks();
    try {
      for (let retry = 0; ;) {
        remaining();
        try {
          return await withBackfillSnapshot(() => this.attempt(work, deadline, remaining, regex, options.repeatableRead === true));
        } catch (error) {
          if (isPendingRegexCheck(error)) continue;
          if (!isTransactionConflict(error) || retry++ >= 3) throw error;
        }
      }
    } catch (error) {
      if (error === expired || isTransactionTimeout(error))
        throw new TransactionDeadlineExceeded();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async attempt<T>(
    work: (tx: Transaction) => Promise<T>,
    deadline: Promise<never>,
    remaining: () => number,
    regex: TransactionRegexChecks,
    repeatableRead: boolean,
  ): Promise<T> {
    const connecting = this.pool.connect();
    const client = await Promise.race([deadline, connecting]).catch(
      (error: unknown) => {
        if (error === expired)
          void connecting.then(
            (late) => late.release(),
            () => undefined,
          );
        throw error;
      },
    );
    let broken = false;
    let committed = false;
    const wakeups = new Set<string>();
    workWakeups.set(client, wakeups);
    const disconnected = () => {
      broken = true;
    };
    client.on('error', disconnected);
    const pending: DomainEvent[] = [];
    let previous:
      | Awaited<ReturnType<typeof readTransactionTimeouts>>
      | undefined;
    try {
      previous = await Promise.race([
        deadline,
        readTransactionTimeouts(client),
      ]);
      const timeout = `${remaining()}ms`;
      await Promise.race([
        deadline,
        setTransactionTimeouts(client, { active: timeout, idle: timeout }),
      ]);
      remaining();
      await Promise.race([deadline, client.query(repeatableRead ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN')]);
      const fence = schedulerFence.getStore();
      if (fence) await Promise.race([deadline, assertSchedulerLease(client, fence)]);
      regex.bind(client);
      const tx: Transaction = {
        client,
        publish: (event) => {
          pending.push(event);
        },
      };
      const writing = this.current.run(tx, async () => {
        const value = await work(tx);
        regex.assertComplete();
        remaining();
        // The request's audit context carries the credential for every protected HTTP mutation.
        // Check after all resource locks, including locks acquired by the writes themselves.
        const request = auditContext.getStore();
        if (request?.oauthClientId && request.credentialId && request.actorId)
          await requireLiveOAuthToken(client, request.credentialId, request.actorId, request.projectId ?? undefined);
        await appendAudit(client, value);
        await appendEvents(client, pending);
        return value;
      });
      const result = await Promise.race([deadline, writing]);
      remaining();
      await Promise.race([deadline, client.query('COMMIT')]);
      committed = true;
      return result;
    } catch (error) {
      // Closing the session rolls back and isolates callbacks that finish late.
      if (error === expired || isTransactionTimeout(error)) broken = true;
      if (!broken) {
        try {
          await Promise.race([deadline, client.query('ROLLBACK')]);
        } catch (rollbackError) {
          broken = true;
          if (rollbackError === expired) throw rollbackError;
        }
      }
      if (isPendingRegexCheck(error)) {
        if (broken) throw expired;
        try {
          await Promise.race([deadline, regex.evaluate(client)]);
        } catch (evaluationError) {
          broken = true;
          throw evaluationError;
        }
      }
      throw error;
    } finally {
      regex.unbind(client);
      try {
        if (previous && !broken)
          await Promise.race([
            deadline,
            setTransactionTimeouts(client, previous),
          ]);
      } catch {
        broken = true;
      } finally {
        workWakeups.delete(client);
        client.off('error', disconnected);
        client.release(broken);
        if (committed) for (const queue of wakeups) this.wakeWork(queue);
      }
    }
  }
  async onApplicationShutdown() {
    await this.pool.end();
  }
}
