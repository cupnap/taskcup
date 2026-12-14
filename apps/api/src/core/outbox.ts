import { runOutboxCommand } from './outbox/command';

export { positiveInteger, timeoutMs } from './outbox/configuration';
export { OutboxDispatcher } from './outbox/dispatcher';
export { appendEvents } from './outbox/storage';

if (require.main === module) {
  void runOutboxCommand(process.argv[2]).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
