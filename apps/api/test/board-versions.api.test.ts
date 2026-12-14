import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Board, BoardIssue, BoardOverview, Issue, Page, ReleaseVersion, VersionTransfer } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

async function fixture(t: TestContext) {
  const ctx = await issueFixture(t);
  const {request, main, admin, member} = ctx;
  const boards = '/projects/' + main.id + '/boards';
  const versions = '/projects/' + main.id + '/versions';
  const board = (kind: 'scrum' | 'kanban') =>
    request(admin, boards, 'POST', {name: 'Складская логистика ' + kind, kind}).then(res => response<Board>(res, 201));
  const version = (name: string) =>
    request(admin, versions, 'POST', {name}).then(res => response<ReleaseVersion>(res, 201));
  const create = (title: string, body: Record<string, unknown> = {}) =>
    request(member, ctx.list, 'POST', {title, ...body}).then(res => response<Issue>(res, 201));
  const hidden = async (issue: Issue) => {
    const level = await response<{id: string}>(await request(admin, '/projects/' + main.id + '/permission-levels', 'POST', {
      name: 'Договоры внутреннего пользования', principals: ['user:' + admin.id],
    }), 201);
    await response(await request(admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id}), 204);
    return level;
  };
  return {...ctx, boards, versions, board, version, create, hidden};
}

test('backlog filters cards and totals by fix version and authorizes atomic assignments including no version', async (t) => {
  const {request, admin, viewer, member, outsider, board, version, create, hidden, versions, db, project} = await fixture(t);
  const scrum = await board('scrum');
  const path = '/boards/' + scrum.id;
  const [past, next] = await Promise.all([version('Маршруты 2.3'), version('Маршруты 2.4')]);
  const lead = await create('Подготовить накладные северного региона', {extensions: {fixVersions: [past.id]}});
  const nextOnly = await create('Сверить тарифы доставки', {extensions: {fixVersions: [next.id]}});
  const without = await create('Уточнить ставку перевозчика', {extensions: {affectedVersions: [next.id]}});
  const secret = await create('Пересмотреть закрытый договор');
  await hidden(secret);
  const update = (actor: typeof admin, issueIds: string[], versionId: string | null) =>
    request(actor, path + '/version', 'POST', {issueIds, versionId});
  await rejected(await update(viewer, [lead.id], next.id), 403, 'FORBIDDEN');
  for (const id of [secret.id, randomUUID()])
    await rejected(await update(member, [lead.id, id], next.id), 404, 'NOT_FOUND');
  await rejected(await update(outsider, [lead.id], next.id), 404, 'NOT_FOUND');
  await rejected(await update(member, [lead.id], 'мусор'), 400, 'INVALID_INPUT');
  await rejected(await update(member, [lead.id], randomUUID()), 404, 'NOT_FOUND');
  const privateProject = await project('ROUTE', outsider);
  const otherVersion = await response<ReleaseVersion>(await request(outsider,
    '/projects/' + privateProject.id + '/versions', 'POST', {name: 'Частный план маршрутов'}), 201);
  await rejected(await update(member, [lead.id], otherVersion.id), 404, 'NOT_FOUND');
  const readIssue = (key: string) => request(member, '/issues/' + key).then(res => response<Issue>(res, 200));
  assert.deepEqual((await readIssue(lead.key)).extensions?.fixVersions, [past.id]);

  await response(await update(member, [lead.id, without.id], next.id), 204);
  const cards = async (id: string) => (await response<Page<BoardIssue>>(
    await request(viewer, path + '/cards?view=backlog&versionId=' + id), 200,
  )).items.map(({id}) => id).sort();
  assert.deepEqual(await cards(next.id), [lead.id, nextOnly.id, without.id].sort());
  const counts = await response<BoardOverview>(await request(viewer, path + '/overview?versionId=' + next.id), 200);
  assert.equal(counts.backlog.find(({sprintId}) => sprintId === null)?.count, 3);
  const assigned = await readIssue(lead.key);
  assert.deepEqual(new Set(assigned.extensions?.fixVersions as string[]), new Set([past.id, next.id]));
  assert.deepEqual((await readIssue(without.key)).extensions?.affectedVersions, [next.id]);
  const published = await db.pool.query("SELECT 1 FROM outbox_events WHERE type='releases.assignments.changed'");
  assert.equal(published.rowCount, 1);

  await response(await request(admin, versions + '/' + past.id + '/archive', 'POST', {}), 200);
  await rejected(await update(member, [nextOnly.id], past.id), 404, 'NOT_FOUND');
  await response(await update(member, [lead.id, without.id], null), 204);
  assert.deepEqual(await cards('none'), [without.id]);
  assert.deepEqual((await readIssue(lead.key)).extensions?.fixVersions, [past.id]);
  await rejected(await request(viewer, path + '/cards?view=backlog&versionId=' + randomUUID()), 404, 'NOT_FOUND');
  await rejected(await request(viewer, path + '/overview?versionId=' + otherVersion.id), 404, 'NOT_FOUND');
  await rejected(await request(viewer, path + '/overview?versionId=мусор'), 400, 'INVALID_INPUT');

  const racing = await version('Резервный маршрут 3.0');
  const [assignment, archive] = await Promise.all([
    update(member, [without.id], racing.id),
    request(admin, versions + '/' + racing.id + '/archive', 'POST', {}),
  ]);
  await response(archive, 200);
  assert.ok([204, 404].includes(assignment.status));
  const raceResult = await readIssue(without.key);
  assert.deepEqual(raceResult.extensions?.fixVersions ?? [], assignment.status === 204 ? [racing.id] : []);
  await rejected(await update(member, [nextOnly.id], racing.id), 404, 'NOT_FOUND');
});

async function awaitKanbanTransfer(f: Pick<Awaited<ReturnType<typeof fixture>>, 'request' | 'admin' | 'versions'>, transfer: VersionTransfer, state: VersionTransfer['state']) {
  const path = f.versions + '/transfers/' + transfer.transferId;
  for (let attempt = 0; attempt < 100; attempt++) {
    const current = await response<VersionTransfer>(await f.request(f.admin, path), 200);
    if (current.state === state) return current;
    await delay(50);
  }
  assert.fail('Kanban Release did not reach ' + state);
}

test('Kanban releases visible rightmost cards once, retaining existing published and affected versions', async (t) => {
  const {request, admin, viewer, member, outsider, board, version, create, hidden, versions, db, user, main} = await fixture(t);
  const releaser = await user('Руководитель Проекта');
  await db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')", [main.id, releaser.id]);
  const kanban = await board('kanban');
  const scrum = await board('scrum');
  const path = '/boards/' + kanban.id;
  const last = kanban.columns.at(-1)!;
  const old = await version('Протокол распределения 1.4');
  const future = await version('Протокол распределения 2.1');
  await response(await request(admin, versions + '/' + old.id + '/release', 'POST', {}), 200);
  const moved = await create('Сверить партии маркировки', {statusId: last.statusIds[0], extensions: {
    fixVersions: [old.id, future.id], affectedVersions: [future.id],
  }});
  const already = await create('Настроить адрес действующей линии', {statusId: last.statusIds[0], extensions: {fixVersions: [old.id]}});
  const secret = await create('Проверить секрет согласования', {statusId: last.statusIds[0]});
  await hidden(secret);
  const leading = await create('Протестировать контрольную выгрузку', {extensions: {fixVersions: [future.id]}});
  const release = (actor: typeof admin, id: string, body: object = {name: 'Мобильная сверка 2026.12', releaseDate: '2026-12-02'}) =>
    request(actor, '/boards/' + id + '/release', 'POST', body);
  await rejected(await release(viewer, kanban.id), 403, 'FORBIDDEN');
  await rejected(await release(outsider, kanban.id), 404, 'NOT_FOUND');
  await rejected(await release(admin, scrum.id), 400, 'KANBAN_BOARD_REQUIRED');
  await rejected(await release(admin, kanban.id, {name: '   '}), 400, 'INVALID_INPUT');

  const list = async () => (await response<Page<BoardIssue>>(
    await request(viewer, path + '/cards?columnId=' + last.id), 200,
  )).items.map(({id}) => id);
  assert.deepEqual(await list(), [moved.id]);
  const gate = await db.pool.connect();
  await gate.query("SELECT pg_advisory_lock(hashtext('releases.transfers'))");
  let transfer: VersionTransfer;
  let later: Issue;
  try {
    const parallel = await Promise.all([
      release(releaser, kanban.id),
      release(releaser, kanban.id, {name: 'Дублирующая сверка 2026.12', releaseDate: '2026-12-02'}),
    ]);
    assert.deepEqual(parallel.map(res => res.status).sort(), [202, 409]);
    transfer = await response<VersionTransfer>(parallel.find(res => res.status === 202)!, 202);
    assert.equal(transfer.state, 'queued');
    await rejected(parallel.find(res => res.status === 409)!, 409, 'VERSION_BUSY');
    assert.deepEqual(await list(), [moved.id]);
    await rejected(await request(member, path + '/version', 'POST', {
      issueIds: [leading.id], versionId: transfer.id,
    }), 409, 'VERSION_BUSY');
    later = await create('Подтвердить внеплановую поставку', {statusId: last.statusIds[0]});
  } finally {
    await gate.query("SELECT pg_advisory_unlock(hashtext('releases.transfers'))");
    gate.release();
  }
  await awaitKanbanTransfer({request, admin, versions}, transfer, 'completed');
  const released = await response<ReleaseVersion>(await request(releaser, versions + '/' + transfer.id), 200);
  assert.equal(released.status, 'released');
  assert.equal(released.releaseDate, '2026-12-02');
  assert.deepEqual(await list(), [later.id]);
  const progress = await response<BoardOverview>(await request(viewer, path + '/overview'), 200);
  assert.equal(progress.columns.find(({columnId}) => columnId === last.id)?.count, 1);
  assert.deepEqual(await response(await request(viewer, path + '/cards/' + moved.id), 200), {items: []});

  const readIssue = (key: string) => request(member, '/issues/' + key).then(res => response<Issue>(res, 200));
  const memberView = await readIssue(moved.key);
  assert.deepEqual(new Set(memberView.extensions?.fixVersions as string[]), new Set([old.id, released.id]));
  assert.deepEqual(memberView.extensions?.affectedVersions, [future.id]);
  assert.deepEqual((await readIssue(already.key)).extensions?.fixVersions, [old.id]);
  assert.deepEqual((await readIssue(leading.key)).extensions?.fixVersions, [future.id]);
  assert.deepEqual((await readIssue(later.key)).extensions?.fixVersions ?? [], []);
  const hiddenMembership = await db.pool.query('SELECT 1 FROM release_issue_versions WHERE issue_id=$1 AND version_id=$2', [secret.id, released.id]);
  assert.equal(hiddenMembership.rowCount, 0);
  const activity = await db.pool.query(
    "SELECT 1 FROM issue_history WHERE issue_id=$1 AND field='fixVersions' AND new_value::text LIKE $2",
    [moved.id, '%' + released.id + '%'],
  );
  assert.equal(activity.rowCount, 1);
  const events = await db.pool.query("SELECT 1 FROM outbox_events WHERE type='releases.changed' AND payload->>'operation'='kanbanRelease'");
  assert.equal(events.rowCount, 1);
  const audits = await db.pool.query(
    "SELECT object_id FROM audit_entries WHERE action='releases.manage' AND route='/boards/:boardId/release'",
  );
  assert.deepEqual(audits.rows, [{object_id: released.id}]);
});

test('Kanban Release resumes after its original actor is re-enabled and publishes only on completion', async t => {
  const f = await fixture(t);
  const {db, main, request, admin, versions} = f;
  const releaser = await f.user('Дежурный координатор');
  await db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')", [main.id, releaser.id]);
  const board = await f.board('kanban');
  const task = await f.create('Сверить остатки после ночной смены', {statusId: board.columns.at(-1)!.statusIds[0]});
  const gate = await db.pool.connect();
  await gate.query("SELECT pg_advisory_lock(hashtext('releases.transfers'))");
  let transfer: VersionTransfer;
  try {
    transfer = await response<VersionTransfer>(await request(releaser, '/boards/' + board.id + '/release', 'POST', {
      name: 'Ночная поставка 2026.12',
    }), 202);
    await db.pool.query('UPDATE users SET active=false WHERE id=$1', [releaser.id]);
    await db.pool.query('UPDATE release_version_transfers SET attempts=7 WHERE id=$1', [transfer.transferId]);
  } finally {
    await gate.query("SELECT pg_advisory_unlock(hashtext('releases.transfers'))");
    gate.release();
  }

  await awaitKanbanTransfer(f, transfer, 'failed');
  const membership = () => db.pool.query(
    'SELECT 1 FROM release_issue_versions WHERE issue_id=$1 AND version_id=$2', [task.id, transfer.id],
  );
  const events = () => db.pool.query(
    "SELECT 1 FROM outbox_events WHERE type='releases.changed' AND payload->>'operation'='kanbanRelease'",
  );
  assert.equal((await membership()).rowCount, 0);
  assert.equal((await events()).rowCount, 0);
  await db.pool.query('UPDATE users SET active=true WHERE id=$1', [releaser.id]);
  await response(await request(admin, versions + '/transfers/' + transfer.transferId + '/retry', 'POST'), 202);
  await awaitKanbanTransfer(f, transfer, 'completed');
  assert.equal((await membership()).rowCount, 1);
  assert.equal((await events()).rowCount, 1);
});

test('Kanban columns with multiple statuses hide fully released cards in card pages and WIP counts', async (t) => {
  const {request, admin, viewer, board, version, create, versions} = await fixture(t);
  const kanban = await board('kanban');
  const path = '/boards/' + kanban.id;
  const last = kanban.columns.at(-1)!;
  const reviewStatus = kanban.statuses.find(({category}) => category === 'in_progress')!.id;
  const doneStatus = last.statusIds[0]!;
  const configured = await response<Board>(await request(admin, path, 'PATCH', {
    name: kanban.name, version: kanban.version, swimlanes: kanban.swimlanes,
    columns: kanban.columns.map(column => {
      if (column.id === last.id) return {...column, statusIds: [doneStatus, reviewStatus]};
      return {...column, statusIds: column.statusIds.filter(id => id !== reviewStatus)};
    }),
  }), 200);
  const old = await version('Учёт грузов 1.6');
  const archived = await version('Пилот приёмки 2.0');
  const next = await version('Учёт грузов 3.1');
  const hidden = await create('Сверить уже выпущенный протокол', {
    statusId: reviewStatus, extensions: {fixVersions: [old.id, archived.id]},
  });
  const mixed = await create('Продолжить доработку протокола', {
    statusId: reviewStatus, extensions: {fixVersions: [old.id, next.id]},
  });
  const unassigned = await create('Завершить шаблоны сопроводительных писем', {statusId: doneStatus});
  await response(await request(admin, versions + '/' + old.id + '/release', 'POST', {}), 200);
  await response(await request(admin, versions + '/' + archived.id + '/archive', 'POST', {}), 200);

  const endpoint = path + '/cards?columnId=' + configured.columns.at(-1)!.id;
  const first = await response<Page<BoardIssue>>(await request(viewer, endpoint + '&limit=1'), 200);
  assert.deepEqual(first.items.map(({id}) => id), [mixed.id]);
  assert.ok(first.nextCursor);
  const second = await response<Page<BoardIssue>>(await request(viewer, endpoint + '&limit=1&cursor=' + first.nextCursor), 200);
  assert.deepEqual(second.items.map(({id}) => id), [unassigned.id]);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(await response(await request(viewer, path + '/cards/' + hidden.id), 200), {items: []});
  const overview = await response<BoardOverview>(await request(viewer, path + '/overview'), 200);
  const column = overview.columns.find(({columnId}) => columnId === last.id);
  assert.equal(column?.count, 2);
  assert.equal(column?.wipCount, 2);
});
