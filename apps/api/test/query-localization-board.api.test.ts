import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Board, BoardIssue, Issue, Page} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

const scenarios = [
  {name: 'without a saved filter', blocks: false},
  {name: 'with a project-only saved filter', q: 'project = SHIP', blocks: false},
  {name: 'with a nested project-only filter', q: 'project = SHIP', nested: true, blocks: false},
  {name: 'with a nested full-text filter', q: 'summary ~ "контейнер"', nested: true, blocks: true},
];

test('a saved full-text board shows the same readable matches as TQL after a dictionary switch', async t => {
  const f = await issueFixture(t);
  const create = (title: string) => f.request(f.admin, f.list, 'POST', {title}).then(result => response<Issue>(result, 201));
  const matching = await create('Vérifier les chevaux du dépôt');
  await create('Inventaire des machines du dépôt');
  const restricted = await create('Transfert des chevaux vers le quai');
  await f.db.pool.query(`
    WITH restricted_level AS (
      INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Только диспетчеры',ARRAY['role:admin']) RETURNING id
    ) UPDATE issues SET security_level_id=(SELECT id FROM restricted_level) WHERE id=$2`, [f.main.id, restricted.id]);
  const q = 'project = SHIP AND summary ~ "cheval"';
  const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Сверка конюшни перед рейсом', q, share: {kind: 'all'},
  }), 201);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Погрузка и отправление', kind: 'kanban', filterId,
  }), 201);
  await f.db.pool.query(`BEGIN;
    INSERT INTO query_regional_documents(configuration,source,source_id,issue_id,terms)
    SELECT 'french',0,id,id,query_weighted_document('french',title,description) FROM issues;
    UPDATE query_index_language SET active='french',requested='french' WHERE singleton;
    COMMIT`);
  const search = await response<{items: Issue[]}>(await f.request(f.viewer, '/query/search?q=' + encodeURIComponent(q)),200);
  assert.deepEqual(search.items.map(({id}) => id),[matching.id]);
  const cards = await response<Page<BoardIssue>>(await f.request(f.viewer, '/boards/' + board.id + '/cards'),200);
  assert.deepEqual(cards.items.map(({id}) => id),[matching.id]);
});

for (const {name, q, nested, blocks} of scenarios) {
  test('rank-only move during the index switch lock ' + name, async t => {
    const f = await issueFixture(t);
    const create = (title: string) => f.request(f.member, f.list, 'POST', {title}).then(result => response<Issue>(result, 201));
    const first = await create('Комиссионный осмотр контейнеров');
    const second = await create('Приёмка контейнеров');
    const save = async (label: string, query: string) => response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
      name: label, q: query, share: {kind: 'all'},
    }), 201);
    const original = q && await save('Поставка контейнеров', q);
    const filter = original && nested ? await save('Проверка поставки', 'filter = "' + original.id + '"') : original;
    const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
      name: 'Приёмка на складе', kind: 'scrum', ...(filter && {filterId: filter.id}),
    }), 201);
    const locker = await f.db.pool.connect();
    await locker.query('BEGIN');
    const {rows: [lock]} = await locker.query<{pid: number}>(
      'SELECT pg_backend_pid() AS pid FROM query_index_language WHERE singleton FOR UPDATE');
    let completed = false;
    const moving = f.request(f.member, '/boards/' + board.id + '/move', 'POST', {
      version: board.version, issueIds: [second.id], beforeId: first.id,
    }).finally(() => {completed = true;});
    let blocked = false;
    let completedUnderLock = false;
    try {
      for (let attempt = 0; attempt < 100 && !completed; attempt++) {
        const {rows: [state]} = await f.db.pool.query<{blocked: boolean}>(`SELECT EXISTS (
          SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
            AND query LIKE '%localization_query_index_language()%' AND $1=ANY(pg_blocking_pids(pid))
        ) AS blocked`, [lock!.pid]);
        blocked = state!.blocked;
        if (blocked) break;
        await delay(50);
      }
      completedUnderLock = completed;
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
    }
    const result = await moving;
    t.diagnostic(JSON.stringify({completedUnderLock, blocked, status: result.status}));
    assert.equal(result.status, 200, await result.text());
    assert.equal(blocked, blocks);
    assert.equal(completedUnderLock, !blocks);
  });
}
