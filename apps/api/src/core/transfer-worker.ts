import type {OnApplicationBootstrap, OnModuleDestroy} from '@nestjs/common';
import {BackgroundPoll} from './background-poll';
import type {Database} from './database';

type Polling = {
  busyMs: number;
  idleMs: number;
  maxIdleMs?: number;
  retryMs?: number;
  wakeOn?: {db: Database; queue: string};
};

// Each instance runs one batch at a time. SQL workers commit their current
// transaction on shutdown. Workers doing I/O can cancel it with transferSignal.
export abstract class TransferWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly controller = new AbortController();
  protected readonly transferSignal = this.controller.signal;
  private readonly poll: BackgroundPoll;
  private unsubscribeWork?: () => void;
  private idleUntil?: number;

  protected constructor(private readonly polling: Polling) {
    this.poll = new BackgroundPoll(async () => {
      this.idleUntil = undefined;
      const worked = await this.transferBatch();
      if (typeof worked !== 'boolean') return worked;
      if (worked) return polling.busyMs;
      return this.idleUntil === undefined ? 'idle' : {idleUntil: this.idleUntil - performance.now()};
    }, {
      idle: {initialMs: polling.idleMs, maxMs: polling.maxIdleMs ?? polling.idleMs},
      onError: () => {
        if (!this.transferSignal.aborted) this.transferFailed?.();
        return polling.retryMs ?? polling.idleMs;
      },
    });
  }

  protected abstract transferBatch(): Promise<boolean | {idleUntil: number}>;
  protected transferFailed?(): void;

  onApplicationBootstrap() {
    const wakeOn = this.polling.wakeOn;
    if (wakeOn) this.unsubscribeWork ??= wakeOn.db.onWork(wakeOn.queue, () => this.wake());
    this.poll.start();
  }

  async onModuleDestroy() {
    this.controller.abort();
    this.unsubscribeWork?.();
    await this.poll.stop();
  }

  protected wake() {
    this.poll.wake();
  }

  protected readonly limitIdle = (delay: number) => {
    this.idleUntil = performance.now() + (delay || this.polling.idleMs);
  };
}
