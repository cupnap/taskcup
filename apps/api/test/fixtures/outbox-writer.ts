import { createOutboxApp } from './outbox-app';
import { Database } from '../../src/core';

async function main() {
  const app = await createOutboxApp();
  await app.init();
  const db = app.get(Database);
  // Suspend dispatch to exercise the exact interval between COMMIT and first delivery.
  await db.onModuleDestroy();
  await db.transaction(async (tx) => {
    const result = await tx.client.query<{ projectId: string }>(
      'SELECT $1::uuid AS "projectId"',
      [process.argv[2]],
    );
    tx.publish({ type: 'project.updated', payload: result.rows[0]! });
  });
  process.kill(process.pid, 'SIGKILL');
}
void main();
