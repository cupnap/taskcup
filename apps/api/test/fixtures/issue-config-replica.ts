import {createApp} from '../../src/bootstrap';

async function main() {
  const app = await createApp();
  await app.listen(0, '127.0.0.1');
  process.send?.('ready');
  process.on('disconnect', () => { void app.close(); });
}

void main().catch(error => {
  console.error('Issue configuration test replica failed to start', error);
  process.exitCode = 1;
  process.disconnect?.();
});
