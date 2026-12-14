import { dashboardParallelGadgets } from '@taskcup/shared';

// Map insertion order is the round-robin queue. Each user keeps FIFO order within their turn.
type Waiter = { deadline: number; gadget: boolean; finish(admitted: boolean): void };
export const userSlots = 4;
export const gadgetSlots = Math.min(userSlots - 1, dashboardParallelGadgets);

export class QueryAdmission {
  private readonly waiting = new Map<string, Set<Waiter>>();
  private readonly running = new Map<string, number>();
  private readonly runningGadgets = new Map<string, number>();
  private active = 0;
  private activeGadgets = 0;

  constructor(private readonly capacity: number) {}

  waitingCount() {
    let count = 0;
    for (const queue of this.waiting.values()) count += queue.size;
    return count;
  }

  acquire(user: string, deadline: number, signal?: AbortSignal, gadget = false): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const queue = this.waiting.get(user) ?? new Set<Waiter>();
      const leave = () => {
        queue.delete(waiter);
        if (!queue.size && this.waiting.get(user) === queue) this.waiting.delete(user);
        waiter.finish(false);
      };
      const waiter: Waiter = {
        deadline,
        gadget,
        finish(admitted) {
          clearTimeout(timer);
          signal?.removeEventListener('abort', leave);
          resolve(admitted);
        },
      };
      const timer = setTimeout(leave, Math.max(0, Math.ceil(deadline - performance.now())));
      signal?.addEventListener('abort', leave, { once: true });
      queue.add(waiter);
      this.waiting.set(user, queue);
      this.dispatch();
    });
  }

  release(user: string, gadget = false) {
    const remaining = this.running.get(user)! - 1;
    if (remaining) this.running.set(user, remaining);
    else this.running.delete(user);
    if (gadget) {
      const remainingGadgets = this.runningGadgets.get(user)! - 1;
      if (remainingGadgets) this.runningGadgets.set(user, remainingGadgets);
      else this.runningGadgets.delete(user);
      this.activeGadgets--;
    }
    this.active--;
    this.dispatch();
  }

  private dispatch() {
    for (const [user, queue] of this.waiting) {
      if (this.active >= this.capacity) break;
      const running = this.running.get(user) ?? 0;
      if (running >= userSlots) continue;
      const runningGadgets = this.runningGadgets.get(user) ?? 0;
      // Reserve admission for foreground queries, including those behind
      // queued gadgets from another tab of the same user.
      const acceptsGadget = runningGadgets < gadgetSlots && this.activeGadgets < Math.max(1, this.capacity - 1);
      const waiter = [...queue].find(waiter => acceptsGadget || !waiter.gadget);
      if (!waiter) continue;
      queue.delete(waiter);
      this.waiting.delete(user);
      if (queue.size) this.waiting.set(user, queue);
      const admitted = performance.now() < waiter.deadline;
      if (admitted) {
        this.active++;
        this.running.set(user, running + 1);
        if (waiter.gadget) {
          this.activeGadgets++;
          this.runningGadgets.set(user, runningGadgets + 1);
        }
      }
      waiter.finish(admitted);
    }
  }
}
