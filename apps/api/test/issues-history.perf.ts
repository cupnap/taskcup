import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, {type TestContext} from 'node:test';
import type { Issue, IssueActivityItem, IssueHistory, IssueOptions, Page } from '@taskcup/shared';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';
import { issueFixture, response } from './issues-fixture';

const historySize = 500;
const warmup = 5;
const samples = 40;
const limitMs = 100;
const tables = ['issues', 'issue_history', 'issue_comments', 'customfield_definitions', 'users'];

async function p95(run: () => Promise<void>) {
  const times: number[] = [];
  for (let index = 0; index < warmup + samples; index++) {
    const start = performance.now();
    await run();
    if (index >= warmup) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.ceil(times.length * 0.95) - 1]!;
}

async function fixture(t: TestContext, large: boolean, mode: 'stale' | 'fresh') {
  const f = await issueFixture(t);
  await disablePerfAutoAnalyze(f.db.pool, tables);
  const people = await Promise.all(Array.from({length: 40}, (_, i) => f.user('Кладовщик смены №' + (i + 1))));
  const regions = ['Северо-Западный', 'Приволжский', 'Уральский', 'Сибирский'].map((name) => ({id: randomUUID(), name}));
  const {rows: [owner, region]} = await f.db.pool.query<{id: string}>(
    `INSERT INTO customfield_definitions(name,kind,owner_project_id,options)
     VALUES('Ответственный за приёмку','user',$1,'[]'),('Регион поставки','select',$1,$2) RETURNING id`,
    [f.main.id, JSON.stringify(regions)],
  );
  const options = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Сверить приёмку зимней поставки по всем региональным складам',
  }), 201);
  const snapshot = (id: string, name: string, kind: string, value: string) => JSON.stringify([{id, name, kind, value}]);
  const userSnapshots = people.map((person) => snapshot(owner!.id, 'Ответственный за приёмку', 'user', person.id));
  const regionSnapshots = regions.map((option) => snapshot(region!.id, 'Регион поставки', 'select', option.id));
  await f.db.pool.query(
    `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
     SELECT $1,($2::uuid[])[1+n%cardinality($2::uuid[])],
       CASE n%4 WHEN 0 THEN $3 WHEN 1 THEN $4 WHEN 2 THEN 'statusId' ELSE 'storyPoints' END,
       CASE n%4 WHEN 0 THEN to_jsonb(($5::text[])[1+n%cardinality($5::text[])])
         WHEN 1 THEN to_jsonb(($6::text[])[1+n%cardinality($6::text[])])
         WHEN 2 THEN to_jsonb(($7::uuid[])[1+n%cardinality($7::uuid[])]) ELSE to_jsonb(n%13) END,
       CASE n%4 WHEN 0 THEN to_jsonb(($5::text[])[1+(n+1)%cardinality($5::text[])])
         WHEN 1 THEN to_jsonb(($6::text[])[1+(n+1)%cardinality($6::text[])])
         WHEN 2 THEN to_jsonb(($7::uuid[])[1+(n+1)%cardinality($7::uuid[])]) ELSE to_jsonb(n%13+1) END,
       now()-n*interval '1 minute'
     FROM generate_series(1,$8::int) n`,
    [issue.id, people.map(({id}) => id), 'customFields.' + owner!.id, 'customFields.' + region!.id,
      userSnapshots, regionSnapshots, options.statuses.map(({id}) => id), large ? 1000 : historySize],
  );
  await f.db.pool.query(
    `INSERT INTO issue_comments(issue_id,author_id,body,created_at)
     SELECT $1,$2,'Проверили партию № '||n||', расхождений с накладной нет.',now()-n*interval '5 minutes'
     FROM generate_series(1,100) n`,
    [issue.id, f.member.id],
  );
  if (large) {
    const actors = people.map(({id}) => id);
    let annual = 0;
    for (let start = 1; start <= 1000; start += 100) {
      const inserted = await f.db.pool.query(
        `WITH seeded AS (
          INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
          SELECT i.project_id,i.number+n,'Разобрать поступление № '||n,i.type_id,i.status_id,i.priority_id,i.author_id
          FROM issues i CROSS JOIN generate_series($3::int,$4::int) n WHERE i.id=$1
          RETURNING id
        )
        INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
        SELECT id,($2::uuid[])[1+n%cardinality($2::uuid[])],'title',
          to_jsonb('Разобрать поступление, черновик '||n),to_jsonb('Разобрать поступление, уточнение '||n),
          now()-n*interval '17 hours'
        FROM seeded CROSS JOIN generate_series(1,500) n`,
        [issue.id, actors, start, start + 99],
      );
      annual += inserted.rowCount ?? 0;
    }
    assert.equal(annual, 500_000);
    await f.db.pool.query(
      `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at,worklog_restriction)
       SELECT $1,$2,'worklog','null',to_jsonb('Закрытая сверка № '||n),now()-n*interval '1 millisecond','role:member'
       FROM generate_series(1,9000) n`,
      [issue.id, f.member.id],
    );
  }
  await analyzePerfTables(f.db.pool, mode, tables);
  return {...f, route: '/issues/' + issue.key};
}

async function measure(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, run: number, large: boolean) {
  const historyPath = f.route + '/history?limit=100';
  const activityPath = f.route + '/activity?limit=100';
  const histories = (cursor = '') => f.request(f.viewer, historyPath + cursor).then(res => response<Page<IssueHistory>>(res, 200));
  const activities = (cursor = '') => f.request(f.viewer, activityPath + cursor).then(res => response<Page<IssueActivityItem>>(res, 200));
  const history = await p95(async () => {
    const page = await histories();
    assert.equal(page.items.length, 100);
    assert.ok(page.items.some(({display}) =>
      display?.fieldName === 'Ответственный за приёмку' && display.afterText?.startsWith('Кладовщик'),
    ));
    assert.ok(page.items.every(({field}) => field !== 'worklog'));
  });
  const activity = await p95(async () => {
    const page = await activities();
    assert.equal(page.items.length, 100);
    assert.ok(page.items.every(item => item.kind !== 'history' || item.history.field !== 'worklog'));
  });
  t.diagnostic(`run ${run}, ${samples} samples: history p95 ${history.toFixed(2)} ms, activity p95 ${activity.toFixed(2)} ms`);
  assert.ok(history < limitMs, `History page p95 ${history.toFixed(2)} ms must be under ${limitMs} ms`);
  assert.ok(activity < limitMs, `Activity page p95 ${activity.toFixed(2)} ms must be under ${limitMs} ms`);
  if (large) {
    for (const read of [histories, activities]) {
      const first = await read();
      assert.ok(first.nextCursor);
      const second = await read('&cursor=' + encodeURIComponent(first.nextCursor));
      assert.equal(second.items.length, 100);
      assert.equal(new Set([...first.items, ...second.items].map(({id}) => id)).size, 200);
      assert.ok(first.items.at(-1)!.createdAt >= second.items[0]!.createdAt);
    }
  }
}

for (const mode of perfStatsModes()) {
  test(`issue history with ${historySize} entries renders a page below ${limitMs} ms on three runs (${mode} statistics)`, async t => {
    for (let run = 1; run <= 3; run++)
      await t.test('run ' + run, async scoped => measure(scoped, await fixture(scoped, false, mode), run, false));
  });
  test(`issue history and activity stay below ${limitMs} ms with 500,000 project entries and 9,000 restricted changes (${mode} statistics)`, async t => {
    const f = await fixture(t, true, mode);
    for (let run = 1; run <= 3; run++)
      await t.test('run ' + run, scoped => measure(scoped, f, run, true));
  });
}
