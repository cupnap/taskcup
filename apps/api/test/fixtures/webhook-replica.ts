import { createApp } from '../../src/bootstrap';

async function main() {
  const app = await createApp();
  await app.listen(0, '127.0.0.1');
  process.send?.({base:(await app.getUrl())+'/api'});
}

void main().catch(error => {
  process.stderr.write(String(error));
  process.exitCode = 1;
});
