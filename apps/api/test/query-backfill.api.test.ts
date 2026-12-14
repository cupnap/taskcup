import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {Pool} from 'pg';
import {tokenHash} from '../src/core';
import {backfillFixture} from './backfill-fixture';
import {rejected, response} from './issues-fixture';

const writer = '40a2a2b0-e24d-44e1-8ff5-b81b32372002';
const project = '41a2a2b0-e24d-44e1-8ff5-b81b32372002';
const issueId = (number: number) => `42000000-0000-4000-8000-${String(number).padStart(12,'0')}`;

async function legacySearch(t: TestContext, before: string, configure: (pool: Pool) => Promise<void>) {
  const cookie = randomBytes(32).toString('hex');
  const fixture = await backfillFixture(t, before, async pool => {
    await pool.query("INSERT INTO users(id,email,name) VALUES($1,'lidia@example.test','Лидия Рыбакова')", [writer]);
    await pool.query(
      "INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES('52000000-0000-4000-8000-000000000002',$1,$2,now()+interval '1 day')",
      [writer, tokenHash(cookie)],
    );
    await pool.query("INSERT INTO projects(id,key,name,lead_id) VALUES($1,'DEPOT','Склад возвратных грузов',$2)", [project, writer]);
    await pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [project, writer]);
    await pool.query(
      `INSERT INTO issues(id,number,project_id,author_id,type_id,status_id,priority_id,title,description,created_at)
       SELECT ('42000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,n,$1,$2,t.id,s.id,p.id,
         'Сверка партии № '||n,CASE WHEN n IN (4,503) THEN 'Заменили блок РЕФРИЖЕРАТОРА 50%_M' ELSE '' END,
         '2024-10-02T08:00:00Z'
       FROM generate_series(1,506) n CROSS JOIN issue_types t CROSS JOIN issue_statuses s CROSS JOIN issue_priorities p
       WHERE t.project_id=$1 AND t.is_default AND s.project_id=$1 AND s.is_default AND p.is_default`,
      [project, writer],
    );
    await pool.query('UPDATE issue_counters SET last_number=506 WHERE project_id=$1', [project]);
    await configure(pool);
  });
  function request(route: string, method = 'GET', body?: unknown) {
    return fetch(fixture.base + route, {
      method,
      headers: {cookie: 'taskcup_session=' + cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  return {
    ...fixture, request,
    async search(q: string) {
      const page = await response<{items: {key: string}[]; count: number}>(
        await request('/query/search?' + new URLSearchParams({q})), 200,
      );
      assert.equal(page.count, page.items.length);
      return page.items.map(({key}) => key);
    },
    async firstPortion(job: string) {
      const worker = fixture.worker();
      for (let portion = 0; portion < 100; portion++) {
        const state = await fixture.progress(job);
        assert.ok(state, 'missing backfill ' + job);
        assert.equal(state.completed, false, 'fixture must span at least two portions');
        if (state.last_id) return state.last_id;
        await worker.step();
      }
      assert.fail('backfill did not start: ' + job);
    },
  };
}

test('legacy substring search keeps API matches across backfill, restart and issue writes', async t => {
  const f = await legacySearch(t, '1703', async () => {});
  const search = 'simpleText ~ "РИЖЕРАТОРА 50%_M" ORDER BY key';
  assert.deepEqual(await f.search(search), ['DEPOT-4', 'DEPOT-503']);
  const count = async () => (await f.db.pool.query<{total: number}>('SELECT count(*)::int AS total FROM query_issue_substrings')).rows[0]!.total;
  assert.equal(await count(), 0, 'the migration must leave old issue text to the worker');
  await rejected(await f.request('/query/search?' + new URLSearchParams({q: 'simpleText ~ currentUser()'})), 400, 'TQL_INVALID');

  assert.equal(await f.firstPortion('query.issue_substrings'), issueId(500));
  assert.equal(await count(), 500);
  assert.deepEqual(await f.search(search), ['DEPOT-4', 'DEPOT-503']);
  await response(await f.request('/issues/DEPOT-4', 'PATCH', {description: '', descriptionVersion: 1}), 200);
  await response(await f.request('/issues/DEPOT-503', 'PATCH', {title: 'Срочная проверка возвратного груза'}), 200);
  await response(await f.request('/projects/' + project + '/issues', 'POST', {title: 'Поставка: рижератора 50%_m'}), 201);
  const during = await f.search(search);
  assert.deepEqual(during, ['DEPOT-503', 'DEPOT-507']);

  await f.fill('query.issue_substrings', f.worker());
  assert.equal((await f.progress('query.issue_substrings'))!.last_id, issueId(506));
  assert.equal(await count(), 507);
  assert.deepEqual(await f.search(search), during);
});

test('legacy status dates and login windows keep API results across a restarted backfill', async t => {
  const f = await legacySearch(t, '2450', async pool => {
    await pool.query(
      `INSERT INTO issue_statuses(project_id,name,category,position)
       VALUES($1,'На сверке','in_progress',4),($1,'Ожидает экспедитора','todo',5)`, [project],
    );
    await pool.query(
      `UPDATE issues SET status_id=(SELECT id FROM issue_statuses WHERE project_id=$1 AND category='in_progress' AND position=2)
       WHERE project_id=$1 AND number IN (4,503)`, [project],
    );
    await pool.query(
      `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
       SELECT i.id,$2,'statusId',to_jsonb(old.id),to_jsonb(i.status_id),'2024-12-05T08:00:00Z'
       FROM issues i JOIN issue_statuses old ON old.project_id=i.project_id AND old.position=5
       WHERE i.project_id=$1 AND i.number IN (4,503)`, [project, writer],
    );
    await pool.query("UPDATE sessions SET created_at=now()-interval '1 hour' WHERE user_id=$1", [writer]);
    await pool.query(
      `INSERT INTO sessions(id,user_id,token_hash,expires_at,created_at)
       VALUES('52000000-0000-4000-8000-000000000001',$1,'previous-legacy-login',now()+interval '1 day','2024-10-01T00:00:00Z')`, [writer],
    );
    await pool.query(
      `INSERT INTO sessions(id,user_id,token_hash,expires_at,created_at)
       SELECT ('51000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,'retained-login-'||n,
         now()+interval '1 day','2024-09-28T00:00:00Z'::timestamptz-n*interval '1 hour'
       FROM generate_series(1,504) n`, [writer],
    );
  });
  const job = 'query.status_category_dates';
  const date = 'statusCategoryChangedDate >= "2024-12-01" AND statusCategoryChangedDate < "2025-01-01" ' +
    'AND statusCategory = "In Progress" ORDER BY statusCategoryChangedDate,key';
  const selectedDate = 'project = "DEPOT" AND key IN (DEPOT-4, DEPOT-5) AND ' + date;
  const alternativeDates = 'project = DEPOT AND (key = DEPOT-4 OR statusCategoryChangedDate > "9999-12-01") ' +
    'ORDER BY statusCategoryChangedDate,key';
  const dateKeys = ['DEPOT-4', 'DEPOT-503'];
  assert.deepEqual(await f.search(date), dateKeys);
  assert.deepEqual(await f.search(selectedDate), ['DEPOT-4']);
  assert.deepEqual(await f.search(alternativeDates), ['DEPOT-4']);
  assert.equal((await f.db.pool.query('SELECT 1 FROM issues WHERE query_status_entered_at IS NOT NULL')).rowCount, 0,
    'the migration must leave old status history to the worker');
  const login = 'key IN (DEPOT-4, DEPOT-503) AND created >= lastLogin() AND created < currentLogin() ORDER BY key';
  assert.deepEqual(await f.search(login), dateKeys);
  await rejected(await f.request('/query/search?' + new URLSearchParams({q: 'statusCategoryChangedDate > "не дата"'})), 400, 'TQL_INVALID');

  assert.equal(await f.firstPortion('query.previous_login'), '51000000-0000-4000-8000-000000000500');
  await f.db.pool.query("DELETE FROM sessions WHERE token_hash='previous-legacy-login'");
  assert.deepEqual(await f.search(login), dateKeys);
  await f.fill('query.previous_login', f.worker());
  assert.deepEqual(await f.search(login), dateKeys);
  assert.equal((await f.db.pool.query('SELECT FROM query_preserved_login_times')).rowCount, 0);

  assert.equal(await f.firstPortion(job), issueId(500));
  await f.db.pool.query("UPDATE issue_statuses SET category='in_progress' WHERE project_id=$1 AND position=5", [project]);
  assert.deepEqual(await f.search(date), dateKeys);
  assert.deepEqual(await f.search(selectedDate), ['DEPOT-4']);
  assert.deepEqual(await f.search(alternativeDates), ['DEPOT-4']);
  const {rows: [target]} = await f.db.pool.query<{id: string}>(
    "SELECT id FROM issue_statuses WHERE project_id=$1 AND name='На сверке'", [project],
  );
  // Like a workflow transition, update the issue first and then append its change in the same transaction.
  await f.db.transaction(async ({client}) => {
    const {rows: [previous]} = await client.query<{status_id: string}>('SELECT status_id FROM issues WHERE id=$1', [issueId(503)]);
    await client.query('UPDATE issues SET status_id=$2 WHERE id=$1', [issueId(503), target!.id]);
    await client.query(
      "INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value) VALUES($1,$2,'statusId',to_jsonb($3::uuid),to_jsonb($4::uuid))",
      [issueId(503), writer, previous!.status_id, target!.id],
    );
  });
  const during = await f.search(date);
  assert.deepEqual(during, dateKeys);
  assert.deepEqual(await f.search(login), dateKeys);

  const restarted = f.worker();
  await f.fill(job, restarted);
  assert.equal((await f.progress(job))!.last_id, issueId(506));
  assert.deepEqual(await f.search(date), during);
  assert.deepEqual(await f.search(selectedDate), ['DEPOT-4']);
  assert.deepEqual(await f.search(alternativeDates), ['DEPOT-4']);
  assert.deepEqual(await f.search(login), dateKeys);
});

test('updatedBy preserves existing comment creation across a restarted fill and concurrent deletion', async t => {
  const contributor = '64000000-0000-4000-8000-000000000001';
  const commentId = (number: number) => '65000000-0000-4000-8000-' + String(number).padStart(12, '0');
  const f = await legacySearch(t, '2460', async pool => {
    await pool.query("INSERT INTO users(id,email,name) VALUES($1,'forwarder@example.test','Алексей Логинов')", [contributor]);
    await pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project, contributor]);
    await pool.query(`
      INSERT INTO issue_comments(id,issue_id,author_id,body,created_at)
      SELECT ('65000000-0000-4000-8000-'||lpad(number::text,12,'0'))::uuid,
        id,$1,'Водитель подтвердил доставку партии № '||number,'2025-01-03T08:30:00Z'
      FROM issues WHERE project_id=$2`, [contributor, project]);
  });
  const job = 'query.comment_activity';
  const query = 'key IN (DEPOT-4, DEPOT-503) AND key IN updatedBy("Алексей Логинов","2025-01-03","2025-01-03") ORDER BY key';
  const expected = ['DEPOT-4', 'DEPOT-503'];
  assert.deepEqual(await f.search(query), expected);
  const count = async () => (await f.db.pool.query<{count: number}>(
    "SELECT count(*)::int AS count FROM query_comment_activity WHERE kind='created' AND actor_id=$1", [contributor],
  )).rows[0]!.count;
  assert.equal(await count(), 0, 'migration leaves old comments to the worker');
  assert.equal(await f.firstPortion(job), commentId(500));

  const path = '/issues/DEPOT-503/comments';
  await response(await f.request(path + '/' + commentId(503), 'DELETE'), 204);
  const added = await response<{id: string}>(await f.request(path, 'POST', {body: 'Груз принят кладовщиком'}), 201);
  assert.deepEqual(await f.search(query), expected);
  await f.fill(job, f.worker());
  assert.equal(await count(), 506);
  assert.deepEqual(await f.search(query), expected);
  assert.equal((await f.db.pool.query(
    "SELECT FROM query_comment_activity WHERE comment_id=$1 AND kind='created'", [added.id],
  )).rowCount, 1);
});
