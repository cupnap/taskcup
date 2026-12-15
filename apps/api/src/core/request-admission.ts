// Map insertion order is the round-robin queue. Each owner keeps FIFO order within their turn.
type Waiter = { deadline: number; secondary: boolean; finish(admitted: boolean): void };

export class RequestAdmission {
  private readonly waiting = new Map<string, Set<Waiter>>();
  private readonly running = new Map<string, number>();
  private readonly runningSecondary = new Map<string, number>();
  private active = 0;
  private activeSecondary = 0;

  private queued = 0;

  constructor(private readonly capacity: number, private readonly limits: {
    ownerSlots: number;
    secondarySlots: number;
    secondaryCapacity?: number;
    queueCapacity?: number;
    ownerQueueCapacity?: (owner: string) => number;
  }) {}

  waitingCount() {
    return this.queued;
  }

  full(owner: string) {
    return this.queued >= (this.limits.queueCapacity ?? Infinity) ||
      (this.waiting.get(owner)?.size ?? 0) >= (this.limits.ownerQueueCapacity?.(owner) ?? Infinity);
  }

  acquire(owner: string, deadline: number, signal?: AbortSignal, secondary = false): Promise<boolean> {
    if (signal?.aborted || this.full(owner)) return Promise.resolve(false);
    const queue = this.waiting.get(owner) ?? new Set<Waiter>();
    return new Promise((resolve) => {
      const leave = () => {
        if (!queue.delete(waiter)) return;
        this.queued--;
        if (!queue.size && this.waiting.get(owner) === queue) this.waiting.delete(owner);
        waiter.finish(false);
      };
      const waiter: Waiter = {
        deadline,
        secondary,
        finish(admitted) {
          clearTimeout(timer);
          signal?.removeEventListener('abort', leave);
          resolve(admitted);
        },
      };
      const timer = setTimeout(leave, Math.max(0, Math.ceil(deadline - performance.now())));
      signal?.addEventListener('abort', leave, { once: true });
      queue.add(waiter);
      this.queued++;
      this.waiting.set(owner, queue);
      this.dispatch();
    });
  }

  release(owner: string, secondary = false) {
    const remaining = this.running.get(owner)! - 1;
    if (remaining) this.running.set(owner, remaining);
    else this.running.delete(owner);
    if (secondary) {
      const remainingSecondary = this.runningSecondary.get(owner)! - 1;
      if (remainingSecondary) this.runningSecondary.set(owner, remainingSecondary);
      else this.runningSecondary.delete(owner);
      this.activeSecondary--;
    }
    this.active--;
    this.dispatch();
  }

  private dispatch() {
    for (const [owner, queue] of this.waiting) {
      if (this.active >= this.capacity) break;
      const running = this.running.get(owner) ?? 0;
      if (running >= this.limits.ownerSlots) continue;
      const runningSecondary = this.runningSecondary.get(owner) ?? 0;
      // Keep places for primary work, including requests queued behind secondary work.
      const acceptsSecondary = runningSecondary < this.limits.secondarySlots &&
        this.activeSecondary < (this.limits.secondaryCapacity ?? Math.max(1, this.capacity - 1));
      const waiter = [...queue].find(waiter => acceptsSecondary || !waiter.secondary);
      if (!waiter) continue;
      queue.delete(waiter);
      this.queued--;
      this.waiting.delete(owner);
      if (queue.size) this.waiting.set(owner, queue);
      const admitted = performance.now() < waiter.deadline;
      if (admitted) {
        this.active++;
        this.running.set(owner, running + 1);
        if (waiter.secondary) {
          this.activeSecondary++;
          this.runningSecondary.set(owner, runningSecondary + 1);
        }
      }
      waiter.finish(admitted);
    }
  }
}
