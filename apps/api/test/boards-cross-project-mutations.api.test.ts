import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import type {Board, BoardIssue, BoardMoveResult, Issue, IssueOptions, Page, ReleaseVersion, VersionTransfer} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

async function composedBoard(t: TestContext) {
  const f = await issueFixture(t);
  const warehouse = await f.project('WARE');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')", [warehouse.id, f.member.id]);
  const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Приёмка для обеих площадок', q: 'labels = "приёмка"', share: {kind: 'all'},
  }), 201);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Доставка между площадками', kind: 'kanban', filterId,
  }), 201);
  const route = '/boards/' + board.id;
  const create = async (project: string, title: string, selected = true, typeId?: string) =>
    response<Issue>(await f.request(f.admin, '/projects/' + project + '/issues', 'POST', {
      title, labels: selected ? ['приёмка'] : ['инвентарь'], typeId,
    }), 201);
  const memberCanEditSecondary = async () => {
    await f.db.pool.query("UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2", [warehouse.id, f.member.id]);
  };
  return {...f, warehouse, board, filterId, route, create, memberCanEditSecondary};
}

test('composed board mutations check the card project and refuse cards and anchors outside the saved filter', async (t) => {
  const f = await composedBoard(t);
  const main = await f.create(f.main.id, 'Принять возврат от курьерской службы');
  const secondary = await f.create(f.warehouse.id, 'Принять пломбы склада № 12');
  const excluded = await f.create(f.warehouse.id, 'Согласовать остатковую ведомость', false);
  const done = f.board.columns.find(column => f.board.statuses.some(
    status => status.category === 'done' && column.statusIds.includes(status.id),
  ))!;
  const move = (body: Record<string, unknown>) => f.request(f.member, f.route + '/move', 'POST', {version: f.board.version, ...body});
  const combined = {issueIds: [main.id, secondary.id], columnId: done.id};
  await rejected(await move({issueIds: combined.issueIds}), 403, 'FORBIDDEN');
  assert.equal((await response<Issue>(await f.request(f.member, '/issues/' + main.key), 200)).statusId, main.statusId);
  await f.memberCanEditSecondary();
  const result = await response<BoardMoveResult>(await move(combined), 200);
  assert.equal(result.kind, 'moved');
  if (result.kind === 'moved') {
    assert.deepEqual(result.items.map(({key}) => key).sort(), [main.key, secondary.key].sort());
    assert.ok(result.items.every(({columnId, statusCategory}) => columnId === done.id && statusCategory === 'done'));
    assert.equal(new Set(result.items.map(({statusId}) => statusId)).size, 2);
  }
  await response(await move({issueIds: [secondary.id], columnId: done.id, beforeId: main.id}), 200);
  const {items} = await response<Page<BoardIssue>>(await f.request(f.member, f.route + '/cards?columnId=' + done.id), 200);
  assert.deepEqual(items.map(({id}) => id), [secondary.id, main.id]);
  await rejected(await move({issueIds: [excluded.id], columnId: done.id}), 404, 'NOT_FOUND');
  await rejected(await move({issueIds: [secondary.id], beforeId: excluded.id}), 404, 'NOT_FOUND');
  await rejected(await move({issueIds: ['мусор']}), 400, 'INVALID_INPUT');
  const {rows} = await f.db.pool.query<{projectId: string}>(
    `SELECT DISTINCT payload->>'projectId' AS "projectId" FROM outbox_events
      WHERE type='issue.updated' AND payload->'fields' ? 'rank'`,
  );
  assert.deepEqual(rows.map(({projectId}) => projectId).sort(), [f.main.id, f.warehouse.id].sort());
});

test('version and epic assignments follow card membership and the version or epic project', async (t) => {
  const f = await composedBoard(t);
  const primary = await f.create(f.main.id, 'Уточнить окна доставки');
  const waiting = await f.create(f.warehouse.id, 'Разобрать повреждённые контейнеры');
  const excluded = await f.create(f.warehouse.id, 'Провести инвентаризацию тележек', false);
  const {types} = await response<IssueOptions>(
    await f.request(f.admin, '/projects/' + f.warehouse.id + '/issue-options'), 200,
  );
  const epic = await f.create(f.warehouse.id, 'Ремонт тары для холодовой цепи', true, types.find(({epic}) => epic)!.id);
  const version = await response<ReleaseVersion>(await f.request(f.admin, '/projects/' + f.warehouse.id + '/versions', 'POST', {
    name: 'Термоконтейнеры 2.8',
  }), 201);
  const assign = (issueIds: string[], versionId: string | null) => f.request(f.member, f.route + '/version', 'POST', {issueIds, versionId});
  const parent = (issueIds: string[], epicId: string | null) => f.request(f.member, f.route + '/epic', 'POST', {issueIds, epicId});
  await rejected(await assign([waiting.id], version.id), 403, 'FORBIDDEN');
  await rejected(await parent([waiting.id], epic.id), 403, 'FORBIDDEN');
  await f.memberCanEditSecondary();
  await rejected(await assign([primary.id, waiting.id], version.id), 404, 'NOT_FOUND');
  await rejected(await parent([primary.id, waiting.id], epic.id), 404, 'NOT_FOUND');
  await rejected(await assign([excluded.id], version.id), 404, 'NOT_FOUND');
  await rejected(await parent([excluded.id], epic.id), 404, 'NOT_FOUND');
  await rejected(await assign([waiting.id], 'мусор'), 400, 'INVALID_INPUT');
  await rejected(await parent([waiting.id], 'мусор'), 400, 'INVALID_INPUT');
  await response(await assign([waiting.id], version.id), 204);
  await response<BoardMoveResult>(await parent([waiting.id], epic.id), 200);
  const issue = await response<Issue>(await f.request(f.member, '/issues/' + waiting.key), 200);
  assert.equal(issue.parentId, epic.id);
  assert.deepEqual(issue.extensions?.fixVersions, [version.id]);
  await response(await assign([primary.id, waiting.id], null), 204);
  await response<BoardMoveResult>(await parent([primary.id, waiting.id], null), 200);
});

async function releaseReaches(f: Awaited<ReturnType<typeof composedBoard>>, transferId: string, expected: VersionTransfer['state']) {
  const path = '/projects/' + f.main.id + '/versions/transfers/' + transferId;
  let state: VersionTransfer['state'] = 'queued';
  for (let attempt = 0; attempt < 80 && (state === 'queued' || state === 'running'); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    ({state} = await response<VersionTransfer>(await f.request(f.admin, path), 200));
  }
  assert.equal(state, expected);
  return path;
}

test('Kanban release applies the saved filter in the background version transfer', async (t) => {
  const f = await composedBoard(t);
  const eligible = await f.create(f.main.id, 'Принять платформы высокой грузоподъёмности');
  const excluded = await f.create(f.main.id, 'Списать складскую оснастку', false);
  const remote = await f.create(f.warehouse.id, 'Принять паллеты от другой площадки');
  for (const issue of [eligible, excluded, remote]) {
    const {statuses} = await response<IssueOptions>(
      await f.request(f.admin, '/projects/' + issue.projectId + '/issue-options'), 200,
    );
    await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {
      statusId: statuses.find(({category}) => category === 'done')!.id,
    }), 200);
  }
  const token = await response<{secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST', {
    name: 'Робот выпусков склада', scopes: ['project:admin'],
  }), 201);
  const release = await response<VersionTransfer>(await fetch(f.base + f.route + '/release', {
    method: 'POST', headers: {authorization: 'Bearer ' + token.secret, 'content-type': 'application/json'},
    body: JSON.stringify({name: 'Поставка морозильного оборудования 2.6'}),
  }), 202);
  await releaseReaches(f, release.transferId, 'completed');
  const {rows} = await f.db.pool.query<{id: string}>(
    "SELECT issue_id AS id FROM release_issue_versions WHERE version_id=$1 AND field='fixVersions'", [release.id],
  );
  assert.deepEqual(rows.map(({id}) => id), [eligible.id]);
});


test('revoking filter sharing stops queued releases and restoring access permits a retry', async (t) => {
  const f = await composedBoard(t);
  const eligible = await f.create(f.main.id, 'Принять многооборотные термоконтейнеры');
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  await response(await f.request(f.admin, '/issues/' + eligible.key, 'PATCH', {
    statusId: statuses.find(({category}) => category === 'done')!.id,
  }), 200);
  await f.db.pool.query("UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2", [f.main.id, f.member.id]);
  const filter = '/query/filters/' + f.filterId;
  const gate = await f.db.pool.connect();
  await gate.query("SELECT pg_advisory_lock(hashtext('releases.transfers'))");
  let transfer: VersionTransfer;
  try {
    transfer = await response<VersionTransfer>(await f.request(f.member, f.route + '/release', 'POST', {
      name: 'Тара для холодильной цепи 4.1',
    }), 202);
    await response(await f.request(f.admin, filter, 'PATCH', {share: {kind: 'private'}}), 200);
    await f.db.pool.query('UPDATE release_version_transfers SET attempts=7 WHERE id=$1', [transfer.transferId]);
  } finally {
    await gate.query("SELECT pg_advisory_unlock(hashtext('releases.transfers'))");
    gate.release();
  }
  const path = await releaseReaches(f, transfer.transferId, 'failed');
  const membership = () => f.db.pool.query('SELECT 1 FROM release_issue_versions WHERE version_id=$1', [transfer.id]);
  assert.equal((await membership()).rowCount, 0);
  await response(await f.request(f.admin, filter, 'PATCH', {share: {kind: 'all'}}), 200);
  await response(await f.request(f.admin, path + '/retry', 'POST'), 202);
  await releaseReaches(f, transfer.transferId, 'completed');
  assert.equal((await membership()).rowCount, 1);
});

test('a card leaving the saved filter during an in-flight move stays outside the mutation', async (t) => {
  const f = await composedBoard(t);
  const folded = await f.create(f.warehouse.id, 'Принять складывающиеся контейнеры на ремонт');
  const writer = await f.db.pool.connect();
  let committed = false;
  try {
    await writer.query('BEGIN');
    await writer.query("UPDATE issues SET labels=ARRAY['оборудование'] WHERE id=$1", [folded.id]);
    const move = f.request(f.admin, f.route + '/move', 'POST', {issueIds: [folded.id], version: f.board.version});
    let waiting = false;
    for (let attempt = 0; attempt < 40 && !waiting; attempt++) {
      const {rowCount} = await f.db.pool.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
          AND query LIKE '%extract(epoch FROM updated_at)::text AS version%'`,
      );
      waiting = !!rowCount;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 25));
    }
    await writer.query('COMMIT');
    committed = true;
    assert.ok(waiting, 'The move reached the issue row lock before the filter change committed');
    await rejected(await move, 404, 'NOT_FOUND');
  } finally {
    if (!committed) await writer.query('ROLLBACK');
    writer.release();
  }
  const {rows: [stored]} = await f.db.pool.query('SELECT board_rank_override FROM issues WHERE id=$1', [folded.id]);
  assert.equal(stored?.board_rank_override, null);
});

test('an authorized administrator can retry a filtered release after its original token was revoked', async (t) => {
  const f = await composedBoard(t);
  const eligible = await f.create(f.main.id, 'Принять изотермические контейнеры из сервиса');
  const other = await f.create(f.main.id, 'Принять собственную партию паллет');
  await f.db.pool.query("UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2", [f.main.id, f.member.id]);
  await response(await f.request(f.admin, '/query/filters/' + f.filterId, 'PATCH', {
    q: 'labels = "приёмка" AND assignee = currentUser()',
  }), 200);
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  await response(await f.request(f.admin, '/issues/' + eligible.key, 'PATCH', {
    statusId: statuses.find(({category}) => category === 'done')!.id, assigneeId: f.admin.id,
  }), 200);
  await response(await f.request(f.admin, '/issues/' + other.key, 'PATCH', {
    statusId: statuses.find(({category}) => category === 'done')!.id, assigneeId: f.member.id,
  }), 200);
  const token = await response<{id: string; secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST', {
    name: 'Робот выпусков холодильного склада', scopes: ['project:admin'],
  }), 201);
  const gate = await f.db.pool.connect();
  await gate.query("SELECT pg_advisory_lock(hashtext('releases.transfers'))");
  let transfer: VersionTransfer;
  try {
    transfer = await response<VersionTransfer>(await fetch(f.base + f.route + '/release', {
      method: 'POST', headers: {authorization: 'Bearer ' + token.secret, 'content-type': 'application/json'},
      body: JSON.stringify({name: 'Термоконтейнеры повышенной прочности 2.4'}),
    }), 202);
    await response(await f.request(f.admin, '/profile/tokens/' + token.id, 'DELETE'), 204);
    await f.db.pool.query('UPDATE release_version_transfers SET attempts=7 WHERE id=$1', [transfer.transferId]);
  } finally {
    await gate.query("SELECT pg_advisory_unlock(hashtext('releases.transfers'))");
    gate.release();
  }
  const path = await releaseReaches(f, transfer.transferId, 'failed');
  await rejected(await f.request(f.viewer, path + '/retry', 'POST'), 403, 'FORBIDDEN');
  await response(await f.request(f.member, path + '/retry', 'POST'), 202);
  await releaseReaches(f, transfer.transferId, 'completed');
  const {rows} = await f.db.pool.query<{id: string}>(
    'SELECT issue_id AS id FROM release_issue_versions WHERE version_id=$1', [transfer.id],
  );
  assert.deepEqual(rows, [{id: eligible.id}]);
});

test('the initiator can retry a release after restoring its deleted filter from an equivalent board query', async (t) => {
  const f = await composedBoard(t);
  const issue = await f.create(f.main.id, 'Принять тару после проверки уплотнений');
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {
    statusId: statuses.find(({category}) => category === 'done')!.id,
  }), 200);
  const gate = await f.db.pool.connect();
  await gate.query("SELECT pg_advisory_lock(hashtext('releases.transfers'))");
  let transfer: VersionTransfer;
  try {
    transfer = await response<VersionTransfer>(await f.request(f.admin, f.route + '/release', 'POST', {
      name: 'Резервная комплектация 3.2',
    }), 202);
    await response(await f.request(f.admin, '/query/filters/' + f.filterId, 'DELETE'), 204);
    await f.db.pool.query('UPDATE release_version_transfers SET attempts=7 WHERE id=$1', [transfer.transferId]);
  } finally {
    await gate.query("SELECT pg_advisory_unlock(hashtext('releases.transfers'))");
    gate.release();
  }
  const path = await releaseReaches(f, transfer.transferId, 'failed');
  await rejected(await f.request(f.admin, path + '/retry', 'POST'), 404, 'NOT_FOUND');
  const {id: replacement} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Резервный фильтр приёмки', q: 'labels = "приёмка"', share: {kind: 'private'},
  }), 201);
  await response(await f.request(f.admin, f.route, 'PATCH', {
    filterId: replacement, version: f.board.version, name: f.board.name,
    swimlanes: f.board.swimlanes, columns: f.board.columns,
  }), 200);
  await response(await f.request(f.admin, path + '/retry', 'POST'), 202);
  await releaseReaches(f, transfer.transferId, 'completed');
  const {rows} = await f.db.pool.query<{id: string}>(
    'SELECT issue_id AS id FROM release_issue_versions WHERE version_id=$1', [transfer.id],
  );
  assert.deepEqual(rows, [{id: issue.id}]);
});
