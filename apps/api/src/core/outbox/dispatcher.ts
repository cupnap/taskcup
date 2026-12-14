import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { BackgroundPoll } from '../background-poll';
import { retentionDays, timeoutMs } from './configuration';
import { markDeclared, pruneOutbox, readPendingConsumers, readReplayConsumers } from './storage';
import { Subscriber, outboxSafetyPollMs, replayPollMs } from './subscriber';
import { isDurable, type Handler, type Subscription } from './subscription';
import { OutboxWatcher } from './watcher';
import type { DiagnosticJobs } from '../diagnostics/jobs';

type DiagnosticJob = ReturnType<DiagnosticJobs['register']>;

function pollFailed(error: unknown) {
  Logger.warn(error instanceof Error ? error.message : 'Delivery failed', 'Outbox');
  return 500;
}

type Listener = {
  config: Subscription;
  handler: Handler;
  live?: BackgroundPoll;
  replay?: BackgroundPoll;
};

export class OutboxDispatcher {
  private readonly subscriptions = new Map<string, Listener>();
  private readonly replica = `${hostname()}:${process.pid}/${randomUUID().slice(0, 8)}`;
  private context?: {
    pool: Pool;
    snapshot: string;
    xmin: string;
    handlerTimeoutMs: number;
    liveLocks: Pool;
    replayLocks: Pool;
    shutdown: AbortController;
    activeHandlers: Map<Promise<unknown>, number>;
  };
  private cleanup?: BackgroundPoll;
  private heartbeat?: BackgroundPoll;
  private watcher?: OutboxWatcher;
  private safety?: BackgroundPoll;
  private replayScan?: BackgroundPoll;
  private diagnostics: DiagnosticJob[] = [];
  private readonly stopping = new Set<Promise<void>>();

  constructor(private readonly jobs?: DiagnosticJobs) {}

  subscribe(handler: Handler, config: Subscription) {
    if (!config.name.trim() || this.subscriptions.has(config.name))
      throw Error(
        'Missing or duplicate outbox subscription name: ' + config.name,
      );
    if (
      config.maxAttempts !== undefined &&
      !(Number.isSafeInteger(config.maxAttempts) && config.maxAttempts > 0)
    )
      throw Error('Invalid outbox retry limit for ' + config.name);
    if (isDurable(config) && config.batch &&
        !(Number.isSafeInteger(config.batch.size) && config.batch.size >= 2 && config.batch.size <= 64))
      throw Error('Invalid outbox batch size for ' + config.name);
    if (isDurable(config) && config.types && (!config.types.length || config.batch))
      throw Error('Typed outbox subscriptions name their types and deliver events one at a time: ' + config.name);
    const entry: Listener = { config, handler };
    this.subscriptions.set(config.name, entry);
    if (this.context) {
      const worker = this.prepare(entry);
      // Take the registration snapshot as soon as the subscription is declared.
      // The delivery poller retries failed registrations.
      void worker.register().catch(() => undefined);
      entry.live?.start();
      entry.replay?.start(null);
      this.watcher?.start();
    }
    return () => {
      if (this.subscriptions.get(config.name) !== entry) return;
      this.subscriptions.delete(config.name);
      if (entry.live) {
        const done = this.stopListener(entry);
        this.stopping.add(done);
        void done.finally(() => this.stopping.delete(done));
      }
    };
  }

  private prepare(entry: Listener) {
    const { config, handler } = entry;
    const {
      pool,
      liveLocks,
      replayLocks,
      snapshot,
      xmin,
      handlerTimeoutMs,
      shutdown,
      activeHandlers,
    } = this.context!;
    const worker = new Subscriber(
      pool,
      liveLocks,
      replayLocks,
      config,
      handler,
      snapshot,
      xmin,
      handlerTimeoutMs,
      shutdown.signal,
      this.replica,
      activeHandlers,
    );
    entry.live = new BackgroundPoll(() => worker.tick(), {
      onError: pollFailed,
      preserveDelayOnWake: isDurable(config),
    });
    if (isDurable(config))
      entry.replay = new BackgroundPoll(() => worker.replayTick(), { onError: pollFailed });
    return worker;
  }

  private async stopListener(entry: Listener) {
    await Promise.all([entry.live?.stop(), entry.replay?.stop()]);
  }

  async start(pool: Pool) {
    const days = retentionDays('OUTBOX_RETENTION_DAYS', 7);
    const letterDays = retentionDays('OUTBOX_DEAD_LETTER_RETENTION_DAYS', 30);
    const staleMs = timeoutMs('OUTBOX_CONSUMER_STALE_MS', 86400000);
    const handlerTimeoutMs = timeoutMs('OUTBOX_HANDLER_TIMEOUT_MS', 10000);
    const maintenanceMs = Math.min(60000, Math.max(1, Math.floor(staleMs / 3)));
    const {
      rows: [start],
    } = await pool.query<{ snapshot: string; xmin: string }>(
      'SELECT s::text AS snapshot,pg_snapshot_xmin(s) AS xmin FROM pg_current_snapshot() s',
    );
    const createLockPool = () => {
      const locks = new Pool(pool.options);
      locks.on('error', (error: Error) => Logger.warn(error.message, 'Outbox'));
      return locks;
    };
    // Separate pools keep a blocked replay from using a live delivery slot.
    this.context = {
      pool,
      ...start!,
      handlerTimeoutMs,
      liveLocks: createLockPool(),
      replayLocks: createLockPool(),
      shutdown: new AbortController(),
      activeHandlers: new Map(),
    };
    const startup = [...this.subscriptions.values()];
    await Promise.all(startup.map((entry) => this.prepare(entry).register()));
    for (const entry of startup) {
      if (this.subscriptions.get(entry.config.name) !== entry) continue;
      entry.live?.start();
      entry.replay?.start(null);
    }
    const { liveLocks } = this.context;
    this.safety = new BackgroundPoll(async () => {
      // Checkpoint and visibility checks can share one statement. The
      // subscriber still takes its lock and rereads the checkpoint to deliver.
      for (const name of await readPendingConsumers(liveLocks, this.durableNames()))
        this.subscriptions.get(name)?.live?.wake();
      return outboxSafetyPollMs;
    }, { onError: pollFailed });
    this.safety.start(outboxSafetyPollMs);
    this.replayScan = new BackgroundPoll(async () => {
      let next = Infinity;
      for (const { name, wait_ms } of await readReplayConsumers(pool, this.durableNames())) {
        if (wait_ms === 0) this.subscriptions.get(name)?.replay?.wake();
        next = Math.min(next, wait_ms);
      }
      if (next === 0) return replayPollMs;
      return {idleUntil: next};
    }, { idle: { initialMs: replayPollMs, maxMs: outboxSafetyPollMs }, onError: pollFailed });
    this.replayScan.start(replayPollMs);
    this.watcher = new OutboxWatcher(pool, () => {
      for (const { live } of this.subscriptions.values()) live?.wake();
    }, () => this.replayScan?.wake(), pollFailed);
    if (this.subscriptions.size) this.watcher.start();
    this.heartbeat = this.maintenance('outbox.heartbeat', async () => {
      const declared = [...this.subscriptions.values()]
        .map(({ config }) => config)
        .filter(isDurable);
      await markDeclared(pool, declared);
      return maintenanceMs;
    });
    this.heartbeat.start(maintenanceMs);
    this.cleanup = this.maintenance('outbox.maintenance',
      () => pruneOutbox(pool, staleMs, days, letterDays, maintenanceMs));
    this.cleanup.start();
  }

  private maintenance(name: string, tick: () => Promise<number>) {
    const diagnostic = this.jobs?.register(name);
    if (diagnostic) this.diagnostics.push(diagnostic);
    return new BackgroundPoll(tick, { diagnostic, onError: pollFailed });
  }

  private durableNames() {
    return [...this.subscriptions.values()].filter(({ config }) => isDurable(config))
      .map(({ config }) => config.name);
  }

  isHealthy() {
    return this.stalledForMs() < 0;
  }
  stalledForMs() {
    const now = performance.now();
    let stalled = -Infinity;
    for (const deadline of this.context?.activeHandlers.values() ?? [])
      stalled = Math.max(stalled,now-deadline);
    return stalled;
  }
  async stop() {
    const context = this.context;
    this.context = undefined;
    context?.shutdown.abort();
    await Promise.all([
      this.cleanup?.stop(),
      this.heartbeat?.stop(),
      this.watcher?.stop(),
      this.safety?.stop(),
      this.replayScan?.stop(),
      ...this.stopping,
      ...[...this.subscriptions.values()].map((entry) =>
        this.stopListener(entry),
      ),
    ]);
    for (const diagnostic of this.diagnostics) diagnostic.remove();
    this.diagnostics = [];
    await Promise.all([context?.liveLocks.end(), context?.replayLocks.end()]);
  }
}
