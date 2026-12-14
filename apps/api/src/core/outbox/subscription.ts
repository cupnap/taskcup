import type { DeliveredEvent } from '@taskcup/shared';

export type Subscription = {
  name: string;
  maxAttempts?: number;
} & ({
  mode: 'broadcast';
} | {
  mode: 'durable';
  fromBeginning?: boolean;
  // A live batch may be replayed as individual events after a failure.
  batch?: {size: number; handle: (events: readonly DeliveredEvent[], signal: AbortSignal) => unknown};
  // The only event types the handler acts on. Other events are passed over in portions, so the
  // subscriber keeps up with a burst of unrelated events instead of handling them one by one.
  types?: readonly DeliveredEvent['type'][];
});
export type DurableSubscription = Extract<Subscription, { mode: 'durable' }>;
export type Handler = (event: DeliveredEvent, signal: AbortSignal) => unknown;

export const isDurable = (config: Subscription): config is DurableSubscription =>
  config.mode === 'durable';
