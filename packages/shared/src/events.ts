import type { z } from 'zod';
import { eventSchemas } from './generated/catalog';
export { eventSchemas };
export {projectFanoutEventNames} from './generated/catalog';
export type EventPayloads = {
  [K in keyof typeof eventSchemas]: z.infer<(typeof eventSchemas)[K]>;
};
export type DomainEvent = {
  [K in keyof EventPayloads]: { type: K; payload: EventPayloads[K] };
}[keyof EventPayloads];
export type DeliveredEvent = DomainEvent & { id: string };
