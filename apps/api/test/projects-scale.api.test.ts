import {test} from 'node:test';
import assert from 'node:assert/strict';
import {io} from 'socket.io-client';
import type {DomainEvent} from '@taskcup/shared';
import { EventBus } from '../src/core';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {createApp} from '../src/bootstrap';
import {setup, connected} from './project-api-fixture';

test('three broadcast restarts deliver live WebSocket events under one second over 50000 old events', async (t) => {
  const { db, member, project } = await setup(t);
  await db.onModuleDestroy();
  await maintenanceTransaction(db.pool, client => client.query(
    `INSERT INTO outbox_events(type,payload)
    SELECT 'project.archived',jsonb_build_object('projectId',$1::uuid) FROM generate_series(1,50000)`,
    [project.id],
  ));
  for (let run = 1; run <= 3; run++) {
    const app = await createApp();
    const history: string[] = [];
    app.get(EventBus).subscribe(
      (event) => {
        if (event.type === 'project.archived') history.push(event.id);
      },
      { mode: 'broadcast', name: 'probe' },
    );
    await app.listen(0, '127.0.0.1');
    const socket = io(await app.getUrl(), {
      transports: ['websocket'],
      extraHeaders: { cookie: member.cookie, origin: 'http://taskcup.test' },
      autoConnect: false,
      reconnection: false,
    });
    try {
      await connected(socket);
      assert.deepEqual(
        await socket
          .timeout(2000)
          .emitWithAck('project.subscribe', { projectId: project.id }),
        { ok: true },
      );
      const live = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(Error('live event exceeded 1 s')),
          1000,
        );
        socket.on('project.event', (event: DomainEvent) => {
          if (event.type === 'project.updated') {
            clearTimeout(timeout);
            resolve();
          }
        });
      });
      const start = performance.now();
      await Promise.all([
        live,
        db.transaction(async (tx) => {
          tx.publish({
            type: 'project.updated',
            payload: { projectId: project.id },
          });
        }),
      ]);
      const elapsed = performance.now() - start;
      t.diagnostic('restart ' + run + ': ' + elapsed.toFixed(1) + ' ms');
      assert.ok(elapsed < 1000);
      assert.deepEqual(history, []);
    } finally {
      socket.disconnect();
      await app.close();
    }
  }
  assert.equal(
    (await db.pool.query(
      "SELECT 1 FROM outbox_consumers WHERE consumer IN ('probe','websocket.projects')",
    )).rowCount,
    0,
  );
});
