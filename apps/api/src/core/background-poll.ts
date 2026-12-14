import { AsyncLocalStorage } from 'node:async_hooks';
import type { DiagnosticJobs } from './diagnostics/jobs';

type PollDelay = number | 'idle' | {idleUntil: number} | undefined;
type PollOptions = {
  idle?: {initialMs: number; maxMs: number};
  onError?: (error: unknown) => number;
  diagnostic?: ReturnType<DiagnosticJobs['register']>;
  preserveDelayOnWake?: boolean;
};
// A worker can be woken from a request, an event handler or a fenced job.
// Its next tick must start with the process context of the polling module.
const runInBackground = AsyncLocalStorage.snapshot();

// One tick at a time. A wake during a tick belongs to the next tick, even
// when the current one is about to report an empty queue.
export class BackgroundPoll {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private started = false;
  private stopped = false;
  private wakeRequested = false;
  private retrying = false;
  private scheduledDelay?: number;
  private idleDelay: number;

  constructor(
    private readonly tick: () => Promise<PollDelay>,
    private readonly options: PollOptions = {},
  ) {
    this.idleDelay = options.idle?.initialMs ?? 0;
  }

  start(delay: number | null = 0) {
    if (this.started || this.stopped) return;
    this.started = true;
    if (delay !== null) this.schedule(delay);
  }

  wake() {
    if (!this.started || this.stopped || this.retrying) return;
    this.resetIdle();
    if (this.running) {
      this.wakeRequested = true;
    } else if (this.scheduledDelay !== 0) {
      clearTimeout(this.timer);
      this.schedule(0);
    }
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private resetIdle() {
    this.idleDelay = this.options.idle?.initialMs ?? 0;
  }

  private schedule(delay: number) {
    if (this.stopped) return;
    this.scheduledDelay = delay;
    this.options.diagnostic?.schedule(delay);
    this.timer = runInBackground(() => setTimeout(() => {
      this.timer = undefined;
      this.scheduledDelay = undefined;
      this.retrying = false;
      this.running = Promise.resolve().then(() => this.run()).then(next => {
        this.running = undefined;
        if (this.stopped) return;
        if (this.options.preserveDelayOnWake && typeof next === 'number' && next > 0)
          this.retrying = true;
        const wakeRequested = this.wakeRequested;
        this.wakeRequested = false;
        if (wakeRequested && !this.retrying) {
          this.schedule(0);
        } else if (next !== undefined) {
          this.schedule(this.delay(next));
        }
      });
    }, delay));
    this.timer.unref();
  }

  private delay(next: Exclude<PollDelay, undefined>) {
    if (typeof next === 'number') {
      this.resetIdle();
      return next;
    }
    const delay = this.idleDelay;
    this.idleDelay = Math.min(2 * delay, this.options.idle?.maxMs ?? delay);
    return next === 'idle' ? delay : Math.min(delay, Math.max(0, next.idleUntil));
  }

  private async run() {
    this.options.diagnostic?.run();
    try {
      const next = await this.tick();
      this.options.diagnostic?.finish();
      return next;
    } catch (error) {
      this.options.diagnostic?.finish(true);
      const retry = this.options.onError?.(error);
      // The retry reads the queue again. Wakes must not shorten the cooldown.
      this.retrying = retry !== undefined;
      return retry;
    }
  }
}
