import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type {CustomFieldContext, CustomFieldDefinition, Issue, VersionTransfer} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {VersionTransferWorker} from '../src/modules/releases/transfer';
import {waitForVersionTransfer} from './fixtures/version-transfer';
import { issueFixture, rejected, response } from './issues-fixture';

test('queued release transfers block new outgoing assignments', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/versions';
  const version = (name: string) => f.request(f.admin, path, 'POST', {name})
    .then(res => response<{id: string}>(res, 201));
  const source = await version('Печать этикеток 4.0');
  const target = await version('Резервная печать 4.1');
  const create = (title: string, statusId?: string) => f.request(f.member, f.list, 'POST', {
    title, statusId, extensions: {fixVersions: [source.id]},
  }).then(res => response<Issue>(res, 201));
  const open = await create('Проверить печать длинного артикула');
  const workerGate = await f.db.pool.connect();
  await workerGate.query("SELECT pg_advisory_lock(hashtext('releases.transfers'))");
  let job: VersionTransfer;
  try {
    const start = (actor: typeof f.admin, moveToId: string) =>
      f.request(actor, path + '/' + source.id + '/release', 'POST', {moveToId});
    await rejected(await start(f.viewer, target.id), 403, 'FORBIDDEN');
    await rejected(await start(f.admin, 'испорченная версия'), 400, 'INVALID_INPUT');
    await rejected(await start(f.admin, randomUUID()), 404, 'NOT_FOUND');
    job = await response<VersionTransfer>(await start(f.admin, target.id), 202);
    assert.equal(job.state, 'queued');
    await rejected(await start(f.admin, target.id), 409, 'VERSION_BUSY');
    await rejected(await f.request(f.member, f.list, 'POST', {
      title: 'Запрещённое назначение уходящего релиза', extensions: {fixVersions: [source.id]},
    }), 409, 'VERSION_BUSY');
    await response(await f.request(f.member, '/issues/' + open.key, 'PATCH', {
      title: 'Печать артикула без блокировки',
    }), 200);
    await rejected(await f.request(f.viewer, path + '/transfers/' + job.transferId), 403, 'FORBIDDEN');
    await rejected(await f.request(f.admin, path + '/transfers/' + randomUUID()), 404, 'NOT_FOUND');
  } finally {
    await workerGate.query("SELECT pg_advisory_unlock(hashtext('releases.transfers'))");
    workerGate.release();
  }
  const state = async () => (await response<VersionTransfer>(
    await f.request(f.admin, path + '/transfers/' + job.transferId), 200,
  )).state;
  for (let attempt = 0; attempt < 100 && await state() !== 'completed'; attempt++) await delay(50);
  assert.equal(await state(), 'completed');
  const events = await f.db.pool.query("SELECT 1 FROM outbox_events WHERE type='releases.changed' AND payload->>'operation'='release'");
  assert.equal(events.rowCount, 1);
});

test('reopening during a release cannot move a membership without recording its history', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/versions';
  const version = (name: string) => f.request(f.admin, path, 'POST', {name})
    .then(res => response<{id: string}>(res, 201));
  const source = await version('Печать этикеток 4.0');
  const target = await version('Резервная печать 4.1');
  const {rows: [done]} = await f.db.pool.query<{id: string}>(
    "SELECT id FROM issue_statuses WHERE project_id=$1 AND category='done'", [f.main.id],
  );
  const create = (title: string, statusId?: string) => f.request(f.member, f.list, 'POST', {
    title, statusId, extensions: {fixVersions: [source.id]},
  }).then(res => response<Issue>(res, 201));
  const open = await create('Проверить печать длинного артикула');
  const reopening = await create('Восстановить печать после замены принтера', done!.id);
  // Simulate a status change between the history insert and a separate UPDATE
  // within a transfer. Production status changes acquire the issue row lock.
  await f.db.pool.query(`
    CREATE FUNCTION reopen_during_version_history() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.issue_id='${open.id}' AND NEW.field='fixVersions' THEN
        UPDATE issues SET status_id=(SELECT status_id FROM issues WHERE id=NEW.issue_id)
        WHERE id='${reopening.id}';
      END IF;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER reopen_during_version_history AFTER INSERT ON issue_history
    FOR EACH ROW EXECUTE FUNCTION reopen_during_version_history();
  `);

  const release = await f.request(f.admin, path + '/' + source.id + '/release', 'POST', {moveToId: target.id});
  if (release.status === 202) {
    const job = await response<VersionTransfer>(release, 202);
    const state = async () => (await response<VersionTransfer>(
      await f.request(f.admin, path + '/transfers/' + job.transferId), 200,
    )).state;
    for (let attempt = 0; attempt < 100 && await state() !== 'completed'; attempt++) await delay(50);
    assert.equal(await state(), 'completed');
  } else await response(release, 200);
  const {rows} = await f.db.pool.query<{id: string; moved: boolean; recorded: boolean}>(`
    SELECT i.id,EXISTS(SELECT 1 FROM release_issue_versions WHERE issue_id=i.id AND version_id=$2) moved,
      EXISTS(SELECT 1 FROM issue_history WHERE issue_id=i.id AND field='fixVersions'
        AND new_value::text LIKE '%' || $2::text || '%') recorded
    FROM issues i WHERE i.id=ANY($1::uuid[])`, [[open.id, reopening.id], target.id]);
  assert.equal(rows.find(row => row.id === open.id)?.moved, true);
  for (const row of rows) assert.equal(row.moved, row.recorded);
});

test('queued merge rebases a required default while explicitly assigning the outgoing version is blocked', async t => {
  const f = await issueFixture(t);
  const project = '/projects/' + f.main.id;
  const path = project + '/versions';
  const add = (name: string) => f.request(f.admin, path, 'POST', {name})
    .then(res => response<{id: string}>(res, 201));
  const source = await add('Региональная поставка 71');
  const target = await add('Сводная поставка 2026.12');
  const picker = await response<CustomFieldDefinition>(await f.request(f.admin, project + '/custom-fields', 'POST', {
    name: 'Обязательная сборка для склада', kind: 'version', required: true, defaultValue: source.id,
  }), 201);
  const create = (title: string, customFields?: object) =>
    f.request(f.member, f.list, 'POST', {title, extensions: {customFields}});
  const prior = await response<Issue>(await create('Терминал со старой сборкой'), 201);
  assert.deepEqual(prior.extensions?.customFields, {[picker.id]: source.id});
  const gate = await f.db.pool.connect();
  let job: VersionTransfer;
  try {
    await gate.query("SELECT pg_advisory_lock(hashtext('releases.transfers'))");
    job = await response<VersionTransfer>(await f.request(
      f.admin, path + '/' + source.id + '/merge', 'POST', {targetId: target.id},
    ), 202);
    await rejected(await create('Явное назначение', {[picker.id]: source.id}), 409, 'VERSION_BUSY');
    const created = await response<Issue>(await create('Задача с обязательной сборкой во время переноса'), 201);
    assert.deepEqual(created.extensions?.customFields, {[picker.id]: target.id});
  } finally {
    await gate.query("SELECT pg_advisory_unlock(hashtext('releases.transfers'))");
    gate.release();
  }
  await waitForVersionTransfer(f, path, job.transferId);
  const moved = await response<Issue>(await f.request(f.member, '/issues/' + prior.key), 200);
  assert.deepEqual(moved.extensions?.customFields, {[picker.id]: target.id});
  assert.deepEqual((await response<Issue>(await create('Терминал после переноса'), 201)).extensions?.customFields, {
    [picker.id]: target.id,
  });
});

test('version retirement rebases contextual defaults and preserves ordered version arrays', async t => {
  const f = await issueFixture(t);
  const project = '/projects/' + f.main.id;
  const path = project + '/versions';
  const add = (name: string) => f.request(f.admin, path, 'POST', {name})
    .then(res => response<{id: string}>(res, 201));
  const source = await add('Партия оборудования 4.0');
  const target = await add('Партия оборудования 4.1');
  const sibling = await add('Резервная партия 4.2');
  const fields = project + '/custom-fields';
  const picker = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name: 'Сборки по договору поставки', kind: 'versions', required: true,
  }), 201);
  const contexts = fields + '/' + picker.id + '/contexts';
  const context = await response<CustomFieldContext>(await f.request(f.admin, contexts, 'POST', {
    name:'Терминалы первой очереди',defaultValue:[source.id,sibling.id,target.id],
  }), 201);
  const create = (title: string) => f.request(f.member, f.list, 'POST', {title}).then(res => response<Issue>(res, 201));
  const prior = await create('Приёмка до объединения релизов');
  assert.deepEqual(prior.extensions?.customFields, {[picker.id]: [source.id,sibling.id,target.id]});
  const job = await response<VersionTransfer>(await f.request(f.admin, path + '/' + source.id + '/merge', 'POST', {
    targetId:target.id,
  }), 202);
  await waitForVersionTransfer(f, path, job.transferId);
  const contextsPage = await response<{items:CustomFieldContext[]}>(await f.request(f.admin, contexts), 200);
  assert.equal(contextsPage.items[0]?.id,context.id);
  assert.deepEqual(contextsPage.items[0]?.defaultValue,[target.id,sibling.id]);
  const moved = await response<Issue>(await f.request(f.member, '/issues/' + prior.key), 200);
  assert.deepEqual(moved.extensions?.customFields,{[picker.id]:[target.id,sibling.id]});
  assert.deepEqual((await create('Приёмка после объединения')).extensions?.customFields,{[picker.id]:[target.id,sibling.id]});
});

test('version deletion resumes from a committed checkpoint after a locked batch and replica restart', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/versions';
  const {id: source} = await response<{id: string}>(await f.request(f.admin, path, 'POST', {
    name: 'Сборка пилотной приёмки',
  }), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Сверить акт приёмки терминала', extensions: {fixVersions: [source]},
  }), 201);
  await f.db.pool.query(`
    WITH inserted AS (
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT project_id,n,type_id,status_id,priority_id,title || ' №' || n,author_id
      FROM issues CROSS JOIN generate_series(2,501) n WHERE id=$1 RETURNING project_id,id
    )
    INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
    SELECT project_id,id,'fixVersions',$2 FROM inserted`, [issue.id, source],
  );
  const blocker = await f.db.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query(`
      SELECT id FROM issues WHERE id=(SELECT issue_id FROM release_issue_versions
        WHERE version_id=$1 ORDER BY issue_id DESC LIMIT 1) FOR UPDATE`, [source],
    );
    const job = await response<VersionTransfer>(await f.request(f.admin, path + '/' + source, 'DELETE'), 202);
    const statusPath = path + '/transfers/' + job.transferId;
    const checkpoint = async () => (await f.db.pool.query<{processed: number; attempts: number}>(
      'SELECT processed,attempts FROM release_version_transfers WHERE id=$1', [job.transferId],
    )).rows[0]!;
    const waitUntil = async (done: () => Promise<boolean>) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (await done()) return;
        await delay(50);
      }
      assert.fail('Timed out waiting for the transfer checkpoint');
    };
    await waitUntil(async () => (await checkpoint()).attempts > 0);
    assert.equal((await checkpoint()).processed, 500);
    await f.app.get(VersionTransferWorker).onModuleDestroy();
    await f.db.pool.query("UPDATE release_version_transfers SET attempts=7,ready_at=clock_timestamp() WHERE id=$1", [job.transferId]);
    const replica = await createApp();
    try {
      await replica.init();
      await waitUntil(async () => (await response<VersionTransfer>(await f.request(f.admin, statusPath), 200)).state === 'failed');
      assert.equal((await checkpoint()).processed, 500);
      await rejected(await f.request(f.viewer, statusPath + '/retry', 'POST'), 403, 'FORBIDDEN');
      await blocker.query('ROLLBACK');
      await response(await f.request(f.admin, statusPath + '/retry', 'POST'), 202);
      await waitForVersionTransfer(f, path, job.transferId);
      await rejected(await f.request(f.admin, statusPath + '/retry', 'POST'), 409, 'VERSION_STATE');
      const counts = await f.db.pool.query(`
        SELECT (SELECT count(*)::int FROM issue_history WHERE field='fixVersions' AND new_value='"[]"'::jsonb) AS changes,
          (SELECT count(*)::int FROM release_issue_versions WHERE version_id=$1) AS remaining,
          (SELECT count(*)::int FROM outbox_events WHERE type='releases.changed'
             AND payload->>'versionId'=$1::text AND payload->>'operation'='delete') AS events`, [source],
      );
      assert.deepEqual(counts.rows, [{changes: 501, remaining: 0, events: 1}]);
    } finally {
      await replica.close();
    }
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});
