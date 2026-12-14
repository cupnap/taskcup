import { createApp } from '../../src/bootstrap';

async function main() {
  const app = await createApp();
  await app.listen(0, '127.0.0.1');
  process.send?.('ready');
  process.on('disconnect', () => { void app.close(); });
}

void main().catch(error => {
  console.error('Mail test replica failed to start', error instanceof Error ? error.name : typeof error);
  process.exitCode = 1;
  process.disconnect?.();
});
