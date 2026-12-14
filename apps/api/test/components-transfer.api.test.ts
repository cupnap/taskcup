import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {ComponentTransfer} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {ComponentTransferWorker} from '../src/modules/components/transfer';
import {waitForComponentTransfer} from './fixtures/component-transfer';
import {issueFixture, rejected, response} from './issues-fixture';

test('component merge queues while a linked issue is locked, blocks new links, and resumes exactly once', async t => {
  const f = await issueFixture(t);
  const catalogue = '/projects/' + f.main.id + '/components';
  const add = async (name: string) => response<{id: string}>(await f.request(f.admin, catalogue, 'POST', {name}), 201);
  const source = await add('Северный терминал');
  const target = await add('Центральный терминал');
  const issue = await response<{id: string; key: string}>(await f.request(f.member, f.list, 'POST', {
    title: 'Сверить накладную № 713', extensions: {components: [source.id, target.id]},
  }), 201);
  const {rows: [restricted]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Только наблюдатели',ARRAY['role:viewer']) RETURNING id",
    [f.main.id],
  );
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [issue.id, restricted!.id]);
  await rejected(await f.request(f.admin, '/issues/' + issue.key), 404, 'NOT_FOUND');
  const merge = () => f.request(f.admin, catalogue + '/' + source.id + '/merge', 'POST', {targetId: target.id});
  const blocker = await f.db.pool.connect();
  let job: ComponentTransfer;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [issue.id]);
    const receipt = await Promise.race([merge(), delay(1500, undefined, {ref: false})]);
    assert.ok(receipt, 'The merge request must return while the linked issue is locked');
    job = await response<ComponentTransfer>(receipt, 202);
    assert.equal(job.id, source.id);
    assert.deepEqual(Object.keys(job).sort(), ['id', 'state', 'transferId']);
    const progress = catalogue + '/transfers/' + job.transferId;
    await rejected(await f.request(f.outsider, progress), 404, 'NOT_FOUND');
    await rejected(await f.request(f.viewer, progress), 403, 'FORBIDDEN');
    await rejected(await f.request(f.admin, catalogue + '/transfers/не-uuid'), 400, 'INVALID_INPUT');
    await rejected(await f.request(f.viewer, catalogue + '/' + target.id, 'DELETE'), 403, 'FORBIDDEN');
    await rejected(await merge(), 409, 'CONFLICT');
    await rejected(await f.request(f.admin, catalogue + '/' + target.id, 'PATCH', {archived: true}), 409, 'CONFLICT');
    await rejected(await f.request(f.member, f.list, 'POST', {
      title: 'Попытка использовать уходящий компонент', extensions: {components: [source.id]},
    }), 409, 'CONFLICT');
    await response(await f.request(f.member, f.list, 'POST', {title: 'Создать задачу в том же проекте'}), 201);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  await waitForComponentTransfer(f, catalogue, job.transferId);
  const {rows: [progress]} = await f.db.pool.query(
    'SELECT processed,total FROM component_transfers WHERE id=$1', [job.transferId],
  );
  assert.deepEqual(progress, {processed: 1, total: 1});
  await rejected(await f.request(f.admin, catalogue + '/' + source.id), 404, 'NOT_FOUND');
  const {rows} = await f.db.pool.query(
    "SELECT old_value,new_value FROM issue_history WHERE issue_id=$1 AND field='components'", [issue.id],
  );
  assert.deepEqual(rows, [{old_value: ['Северный терминал', 'Центральный терминал'], new_value: ['Центральный терминал']}]);
  const {rowCount} = await f.db.pool.query(
    "SELECT 1 FROM outbox_events WHERE type='components.changed' AND payload->>'componentId'=$1 AND payload->>'operation'='merged'",
    [source.id],
  );
  assert.equal(rowCount, 1);
});

test('component deletion survives a failed second batch and resumes from its checkpoint across a worker restart', async t => {
  const f = await issueFixture(t);
  const catalogue = '/projects/' + f.main.id + '/components';
  const {id} = await response<{id: string}>(await f.request(f.admin, catalogue, 'POST', {
    name: 'Региональные склады и кросс-докинг',
  }), 201);
  const issue = await response<{id: string}>(await f.request(f.member, f.list, 'POST', {
    title: 'Оприходовать груз и подготовить акты', extensions: {components: [id]},
  }), 201);
  await f.db.pool.query(
    `WITH inserted AS (
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
        SELECT project_id,n,type_id,status_id,priority_id,title || ' №' || n,author_id
          FROM issues CROSS JOIN generate_series(2,501) n WHERE id=$1 RETURNING project_id,id
      )
      INSERT INTO issue_components(project_id,issue_id,component_id)
      SELECT project_id,id,$2 FROM inserted`, [issue.id, id],
  );
  const blocker = await f.db.pool.connect();
  let job: ComponentTransfer;
  try {
    await blocker.query('BEGIN');
    await blocker.query(
      `SELECT id FROM issues WHERE id=(SELECT issue_id FROM issue_components WHERE component_id=$1
         ORDER BY issue_id DESC LIMIT 1) FOR UPDATE`, [id],
    );
    job = await response<ComponentTransfer>(await f.request(f.admin, catalogue + '/' + id, 'DELETE'), 202);
    const progress = async () => (await f.db.pool.query<{processed: number; attempts: number}>(
      'SELECT processed,attempts FROM component_transfers WHERE id=$1', [job.transferId],
    )).rows[0]!;
    let progressRow = await progress();
    const deadline = Date.now() + 8_000;
    while (!progressRow.attempts && Date.now() < deadline) {
      await delay(25);
      progressRow = await progress();
    }
    assert.equal(progressRow.processed, 500);
    assert.ok(progressRow.attempts > 0);
    const worker = f.app.get(ComponentTransferWorker);
    await worker.onModuleDestroy();
    // Jump to the last automatic retry without waiting through the full backoff.
    await f.db.pool.query("UPDATE component_transfers SET attempts=7,ready_at=clock_timestamp() WHERE id=$1", [job.transferId]);
    const replica = await createApp();
    try {
      await replica.init();
      const status = catalogue + '/transfers/' + job.transferId;
      const finishBy = Date.now() + 5_000;
      do {
        job = await response<ComponentTransfer>(await f.request(f.admin, status), 200);
        if (job.state === 'failed') break;
        await delay(50);
      } while (Date.now() < finishBy);
      assert.equal(job.state, 'failed');
      assert.equal((await progress()).processed, 500);
      await rejected(await f.request(f.viewer, status + '/retry', 'POST'), 403, 'FORBIDDEN');
      await blocker.query('ROLLBACK');
      await response(await f.request(f.admin, status + '/retry', 'POST'), 202);
      await waitForComponentTransfer(f, catalogue, job.transferId);
      await rejected(await f.request(f.admin, status + '/retry', 'POST'), 409, 'CONFLICT');
      const {rows: [counts]} = await f.db.pool.query(
        `SELECT (SELECT count(*)::int FROM issue_history WHERE field='components') AS history,
          (SELECT count(*)::int FROM issue_components WHERE component_id=$1) AS links,
          (SELECT count(*)::int FROM outbox_events WHERE type='components.changed'
            AND payload->>'componentId'=$1::text AND payload->>'operation'='deleted') AS events`, [id],
      );
      assert.deepEqual(counts, {history: 501, links: 0, events: 1});
    } finally {
      await replica.close();
    }
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});
