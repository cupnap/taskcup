import {createHmac, randomBytes} from 'node:crypto';
import type {Request} from 'express';
import {addressBudgetKey, clientAddress} from '../../core/client-address';
import {demoSettings} from '../../core/demo-mode';
import {ApiError} from '../../core/errors';

export const demoAdmissionLock = 'taskcup.demo.admission';

const addressWindow = 300_000;
const globalWindow = 60_000;
const admissionDeadline = 1800;
const maxPending = 16;
type Budget = {used: number; expires: number};

export class DemoAdmission {
  private readonly salt = randomBytes(32);
  private readonly addresses = new Map<string, Budget>();
  private global: Budget = {used: 0, expires: 0};
  private pending = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;

  constructor(private readonly settings: ReturnType<typeof demoSettings>) {}

  async enter<T>(request: Request, create: (timeoutMs: number) => Promise<T>) {
    const deadline = performance.now() + admissionDeadline;
    let timer: NodeJS.Timeout | undefined;
    const waiting = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(demoBusy()), admissionDeadline).unref();
    });
    try {
      const address = addressBudgetKey(await Promise.race([clientAddress(request),waiting]), 64);
      const key = createHmac('sha256', this.salt).update(address).digest('base64url');
      this.charge(key, performance.now());
      if (this.pending >= maxPending) throw demoBusy();
      this.pending++;
      const next = this.tail.then(() => {
        clearTimeout(timer);
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) throw demoBusy();
        return create(remaining);
      });
      this.tail = next.then(() => { this.pending--; }, () => { this.pending--; });
      return await Promise.race([next, waiting]);
    } finally { clearTimeout(timer); }
  }

  private charge(key: string, now: number) {
    this.prune(now);
    const prior = this.addresses.get(key);
    if (this.global.expires <= now) this.global = {used: 0, expires: now + globalWindow};
    if (this.global.used >= this.settings.perMinute || (prior?.used ?? 0) >= this.settings.perAddress)
      throw new ApiError(429, 'RATE_LIMITED', 'Too Many Requests');
    this.global.used++;
    if (prior) prior.used++;
    else this.addresses.set(key, {used: 1, expires: now + addressWindow});
    this.schedule();
  }

  private prune(now: number) {
    for (const [key, entry] of this.addresses) {
      // Fixed windows are inserted in chronological order.
      if (entry.expires > now) break;
      this.addresses.delete(key);
    }
  }

  private schedule() {
    if (this.timer) return;
    const first = this.addresses.values().next().value;
    if (!first) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.prune(performance.now());
      this.schedule();
    }, Math.max(1, first.expires - performance.now())).unref();
  }

  close() {
    clearTimeout(this.timer);
    this.addresses.clear();
  }
}

export const demoBusy = () => new ApiError(503, 'DEMO_BUSY', 'Service unavailable');
