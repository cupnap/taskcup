import { EventBus } from '../../src/core';
import { createOutboxApp } from './outbox-app';

async function main() {
  const app = await createOutboxApp();
  const holding = new Promise<never>(() => undefined);
  app.get(EventBus).subscribe((event) => {
    process.send?.(event.id);
    return holding;
  }, { mode: 'durable', name: process.argv[2]!, fromBeginning: true });
  await app.init();
}

void main();
