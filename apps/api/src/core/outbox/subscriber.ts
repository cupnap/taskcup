import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import type { DeliveredEvent } from '@taskcup/shared';
import { deliveryAbandoned, withDeliveryLock, type DeliveryLane, type DeliverySession } from './claims';
import { markDeclared, readEvents, type Connection, type DeadLetter, type Position, type Row } from './storage';
import { isDurable, type Handler, type Subscription } from './subscription';

const lockPollMs = 80;
export const outboxSafetyPollMs = 5000;
const skipPortion = 256;
export const replayPollMs = 500;
const retryDelay = (attempt: number) =>
  Math.min(30000, 150 * 2 ** (attempt - 1));

function errorMessage(error: unknown) {
  const message =
    error instanceof Error
      ? error.message
      : inspect(error, { customInspect: false });
  return message.replaceAll('\0', '\\0');
}

export class Subscriber {
  private cursor: Position;
  private registration?: Promise<void>;
  private readonly running = new Set<DeliveryLane>();
  constructor(
    private readonly pool: Pool,
    private readonly liveLocks: Pool,
    private readonly replayLocks: Pool,
    private readonly config: Subscription,
    private readonly handle: Handler,
    private readonly snapshot: string,
    xmin: string,
    private readonly handlerTimeoutMs: number,
    private readonly shutdown: AbortSignal,
    private readonly replica: string,
    private readonly activeHandlers: Map<Promise<unknown>, number>,
  ) {
    this.cursor = { writer_xid: xmin, position: '0' };
  }

  register() {
    if (!isDurable(this.config)) return Promise.resolve();
    return (this.registration ??= markDeclared(this.pool, [this.config]).catch(
      (error: unknown) => {
        this.registration = undefined;
        throw error;
      },
    ));
  }

  private async invoke(event: DeliveredEvent, session?: DeliverySession,
    handle: (signal: AbortSignal) => unknown = signal => this.handle(event, signal),
  ) {
    const controller = new AbortController();
    const timeout = Error(`Handler timed out after ${this.handlerTimeoutMs} ms`);
    let softTimer: NodeJS.Timeout | undefined;
    let hardTimer: NodeJS.Timeout | undefined;
    let abandon!: () => void;
    const lifecycle = new Promise<never>((_resolve, reject) => {
      abandon = () => {
        controller.abort(deliveryAbandoned);
        reject(deliveryAbandoned);
      };
      session?.closed.addEventListener('abort', abandon, { once: true });
      softTimer = setTimeout(() => {
        controller.abort(timeout);
        if (!session) {
          reject(timeout);
          return;
        }
        hardTimer = setTimeout(() => {
          Logger.error(
            `${this.config.name} handler for ${event.id} is still running after ${2 * this.handlerTimeoutMs} ms`,
            'Outbox',
          );
          if (session.closed.aborted) return;
          // Keep the lock while the callback is live. After the hard limit, this
          // session can only relinquish its lock by closing.
          session.discard();
          if (this.shutdown.aborted) abandon();
          else this.shutdown.addEventListener('abort', abandon, { once: true });
        }, this.handlerTimeoutMs);
        hardTimer.unref();
      }, this.handlerTimeoutMs);
      softTimer.unref();
    });
    const handling = Promise.resolve().then(() => {
      if (session?.closed.aborted) throw deliveryAbandoned;
      return handle(controller.signal);
    });
    if (session) {
      this.running.add(session.lane);
      this.activeHandlers.set(
        handling,
        performance.now() + 2 * this.handlerTimeoutMs,
      );
    }
    const finished = handling.finally(() => {
      clearTimeout(softTimer);
      clearTimeout(hardTimer);
      if (session) {
        this.running.delete(session.lane);
        this.activeHandlers.delete(handling);
      }
    });
    try {
      await Promise.race([lifecycle, finished]);
    } finally {
      session?.closed.removeEventListener('abort', abandon);
      this.shutdown.removeEventListener('abort', abandon);
    }
  }

  private async deliver(
    event: DeliveredEvent,
    attempt: number,
    session: DeliverySession,
  ): Promise<{ wait: number; error?: string }> {
    await session.claim(event.id);
    try {
      await this.invoke(event, session);
      return { wait: 0 };
    } catch (error) {
      if (error === deliveryAbandoned || session.closed.aborted)
        throw deliveryAbandoned;
      if (attempt < (this.config.maxAttempts ?? 3))
        return { wait: retryDelay(attempt) };
      return { wait: 0, error: errorMessage(error) };
    }
  }

  private async deadLetter(
    db: Connection,
    row: Row,
    attempts: number,
    error: string,
  ) {
    await db.query(
      `INSERT INTO outbox_dead_letters(consumer,event_id,type,payload,attempts,error)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [this.config.name, row.id, row.type, row.payload, attempts, error],
    );
  }

  async tick() {
    if (this.config.mode === 'durable') {
      await this.register();
      return this.withLock(this.liveLocks, 'live', lockPollMs, (client, session) =>
        this.durable(client, session),
      );
    }
    const rows = await readEvents(this.pool, this.cursor, 64, this.snapshot);
    for (const row of rows) {
      if (this.shutdown.aborted) return outboxSafetyPollMs;
      const { writer_xid: _xid, position: _position, ...event } = row;
      try {
        await this.invoke(event);
      } catch (error) {
        Logger.warn(
          `${this.config.name} handler for ${event.id}: ${errorMessage(error)}`,
          'Outbox',
        );
      }
      this.cursor = row;
    }
    return rows.length === 64 ? 0 : outboxSafetyPollMs;
  }

  async replayTick() {
    await this.register();
    // The replay session serializes replays across replicas independently of
    // live delivery. A letter is only visible once its live checkpoint commits.
    await this.withLock(
      this.replayLocks,
      'replay',
      replayPollMs,
      async (client, session) => {
        await this.replay(client, session);
        return replayPollMs;
      },
    );
    return undefined;
  }

  private async replay(client: PoolClient, session: DeliverySession) {
    const {
      rows: [letter],
    } = await client.query<DeadLetter>(
      `SELECT id AS letter_id,event_id AS id,type,payload,retry_attempts
       FROM outbox_dead_letters WHERE consumer=$1 AND retry_at<=statement_timestamp()
       ORDER BY retry_at,id LIMIT 1`,
      [this.config.name],
    );
    if (!letter) return;
    const { letter_id, retry_attempts, ...event } = letter;
    const attempt = retry_attempts + 1;
    const { wait, error } = await this.deliver(event, attempt, session);
    if (wait) {
      await client.query(
        `UPDATE outbox_dead_letters SET retry_attempts=$2,
         retry_at=clock_timestamp()+$3 * interval '1 millisecond' WHERE id=$1`,
        [letter_id, attempt, wait],
      );
    } else if (error !== undefined) {
      await client.query(
        `UPDATE outbox_dead_letters SET attempts=$2,error=$3,failed_at=clock_timestamp(),
         retry_attempts=0,retry_at=NULL WHERE id=$1`,
        [letter_id, attempt, error],
      );
    } else {
      await client.query('DELETE FROM outbox_dead_letters WHERE id=$1', [
        letter_id,
      ]);
    }
  }

  private async durable(client: PoolClient, session: DeliverySession) {
    const {
      rows: [checkpoint],
    } = await client.query<
      Position & { attempts: number; start_snapshot: string | null; retry_wait: number }
    >(
      `SELECT writer_xid,position,attempts,start_snapshot::text,
         CASE WHEN retry_at > statement_timestamp() THEN
           least($2::int,ceil((extract(epoch FROM retry_at)-extract(epoch FROM statement_timestamp()))*1000))::int
         ELSE 0 END AS retry_wait
       FROM outbox_consumers WHERE consumer=$1`,
      [this.config.name, outboxSafetyPollMs],
    );
    if (!checkpoint) return;
    if (checkpoint.retry_wait) return checkpoint.retry_wait;
    const types = isDurable(this.config) ? this.config.types : undefined;
    if (types) return this.deliverTyped(client, session, checkpoint, types);
    const batch = isDurable(this.config) && !checkpoint.attempts ? this.config.batch : undefined;
    const rows = await readEvents(client, checkpoint, batch?.size ?? 1, checkpoint.start_snapshot);
    const [row] = rows;
    if (!row) return;
    if (batch && rows.length > 1) {
      const events = rows.map(({writer_xid: _xid, position: _position, ...event}) => event);
      await session.claim(row.id);
      try {
        await this.invoke(row, session, signal => batch.handle(events, signal));
      } catch (error) {
        if (error === deliveryAbandoned || session.closed.aborted) throw deliveryAbandoned;
        // Attribute retries or a dead letter only to the failing event.
        return this.deliverHead(client, session, row, 1);
      }
      await this.checkpoint(client, rows.at(-1)!);
      return 0;
    }
    return this.deliverHead(client, session, row, checkpoint.attempts + 1);
  }

  // The head is the first event of a declared type; the checkpoint passes the events before it.
  private async deliverTyped(
    client: PoolClient, session: DeliverySession,
    checkpoint: Position & {attempts: number; start_snapshot: string | null}, types: readonly string[],
  ) {
    const rows = await readEvents(client, checkpoint, skipPortion, checkpoint.start_snapshot);
    if (!rows.length) return;
    const head = rows.find(({type}) => types.includes(type));
    if (head) return this.deliverHead(client, session, head, checkpoint.attempts + 1);
    await this.checkpoint(client, rows.at(-1)!);
    return rows.length === skipPortion ? 0 : undefined;
  }

  private async deliverHead(client: PoolClient, session: DeliverySession, row: Row, attempt: number) {
    const { writer_xid: _xid, position: _position, ...event } = row;
    const { wait, error } = await this.deliver(event, attempt, session);
    if (wait) {
      await client.query(
        "UPDATE outbox_consumers SET attempts=$2,retry_at=clock_timestamp()+$3 * interval '1 millisecond' WHERE consumer=$1",
        [this.config.name, attempt, wait],
      );
      return wait;
    }
    await this.checkpoint(client, row, error === undefined ? undefined : {attempt, error});
    return 0;
  }

  private async checkpoint(client: PoolClient, row: Row, dead?: {attempt: number; error: string}) {
    if (dead) {
      await client.query('BEGIN');
      await this.deadLetter(client, row, dead.attempt, dead.error);
    }
    await client.query(
      `UPDATE outbox_consumers SET writer_xid=$2,position=$3,attempts=0,retry_at=NULL,
         start_snapshot=CASE WHEN $2::xid8 < pg_snapshot_xmax(start_snapshot) THEN start_snapshot END
       WHERE consumer=$1`,
      [this.config.name, row.writer_xid, row.position],
    );
    if (dead) await client.query('COMMIT');
  }
  private async withLock(
    pool: Pool,
    lane: DeliveryLane,
    idleMs: number,
    deliver: (client: PoolClient, session: DeliverySession) => Promise<number | undefined>,
  ) {
    // An operator can close the lock session while the callback still runs.
    if (this.running.has(lane)) return idleMs;
    return withDeliveryLock(pool, lane, idleMs, {
      consumer: this.config.name,
      replica: this.replica,
      shutdown: this.shutdown,
    }, deliver);
  }
}
