import assert from 'node:assert/strict';
import test from 'node:test';
import {Pool} from 'pg';
import {AccessService,visibleDocumentIssueRows} from '../src/core';
import {Backfills} from '../src/core/backfills';
import {visibleIssues} from '../src/modules/issues';
import {compileTql} from '../src/modules/query/compiler';
import {staticQueryFields} from '../src/modules/query/fields';
import '../src/modules/query/checklist';
import {migrate} from '../src/migrate';
import {seedPerfIssues} from '../src/seed-perf';
import {completeMigrationBackfills} from './backfill-fixture';
import {revertDerivedColumns} from './issues-derived-migrations';
import {issueFixture} from './issues-fixture';
import {disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['query_documents','query_document_issue_rows','issue_comments','issues','projects','users','project_members','issue_statuses','issue_checklist_items'];
const projects = ['FLEET','CARGO','DEPOT','ROUTE'];
const summaryMismatches = `SELECT count(*)::int AS n FROM issues i WHERE (i.checklist_progress,i.checklist_due) IS DISTINCT FROM (
  (SELECT floor(100.0*count(*) FILTER (WHERE c.done)/nullif(count(*),0))::smallint FROM issue_checklist_items c WHERE c.issue_id=i.id),
  (SELECT min(c.due_date) FROM issue_checklist_items c WHERE c.issue_id=i.id AND NOT c.done))`;

// Replays migrations 1552-1558 on the seeded data while other sessions keep editing
// an issue without a checklist and an issue whose checklist summary is backfilled.
async function remigrate(pool: Pool, mode: string) {
  await revertDerivedColumns(pool);
  const {rows: [plain, listed]} = await pool.query<{id: string}>(
    '(SELECT id FROM issues WHERE number%3<>0 LIMIT 1) UNION ALL (SELECT id FROM issues WHERE number%3=0 LIMIT 1)');
  const started = performance.now();
  let migrating = true;
  const edit = async (id: string) => {
    let slowest = 0;
    while (migrating) {
      const at = performance.now();
      await pool.query("UPDATE issues SET title='Сверка накладной '||number WHERE id=$1", [id]);
      slowest = Math.max(slowest, performance.now() - at);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return slowest;
  };
  const editors = [edit(plain!.id), edit(listed!.id)];
  try {
    await migrate(pool);
    await completeMigrationBackfills(new URL(String(pool.options.connectionString)), 1500);
  } finally {
    migrating = false;
  }
  const [other, backfilled] = await Promise.all(editors);
  const elapsed = performance.now() - started;
  const {rows: [mismatches]} = await pool.query<{n: number}>(summaryMismatches);
  console.log(mode + ' migrations 1552-1558 on 200000 issues: ' + elapsed.toFixed(0) + ' ms; slowest concurrent edit of an issue without a checklist '
    + other!.toFixed(0) + ' ms, of an issue being backfilled ' + backfilled!.toFixed(0) + ' ms');
  assert.equal(mismatches!.n, 0);
  return {elapsed, other: other!};
}

async function seed(pool: Pool, actor: string, mode: 'stale' | 'fresh') {
  await disablePerfAutoAnalyze(pool, tables);
  for (const key of projects) {
    const project = await seedPerfIssues(pool, key, 50_000, {analyze: false});
    await pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project.id, actor]);
  }
  const {rows} = await pool.query<{id: string}>(`
    INSERT INTO users(email,name)
      SELECT 'checker-'||n||'@example.test', CASE WHEN n=1 THEN 'Диспетчер Терминала' ELSE 'Кладовщик '||n END
      FROM generate_series(1,200) n RETURNING id`);
  const team = rows.map(row => row.id);
  await pool.query(`INSERT INTO project_members SELECT p.id,u.id,'member'
    FROM projects p CROSS JOIN unnest($1::uuid[]) u(id) WHERE p.key=ANY($2::text[])`, [team, projects]);
  // Every second issue is a rich document; every third has a description checklist
  // whose open item mentions one of 200 people, every ninth is fully done. Like an
  // import, each row gets its checklist summary in the same write as its document.
  await pool.query(`
    WITH source AS (
      SELECT i.id,i.number,i.description,
        CASE WHEN i.number%7=0 THEN ARRAY[($1::uuid[])[1+i.number%200],$2::uuid] ELSE ARRAY[($1::uuid[])[1+i.number%200]] END AS people
      FROM issues i WHERE i.number%3=0
    ), items AS (
      INSERT INTO issue_checklist_items(issue_id,local_id,position,done,text,assignee_ids,due_date)
      SELECT s.id,v.local_id,v.position,v.done,v.text,v.people,v.due
      FROM source s CROSS JOIN LATERAL (VALUES
        ('seal',0,s.number%9=0,'Проверить пломбы',s.people,current_date+(s.number%40)-20),
        ('docs',1,s.number%2=0 OR s.number%9=0,'Сверить накладную',ARRAY[]::uuid[],CASE WHEN s.number%5=0 THEN DATE '2030-12-25' ELSE current_date+(s.number%40)+20 END)
      ) v(local_id,position,done,text,people,due)
      RETURNING issue_id,done,due_date
    ), summary AS (
      SELECT issue_id,floor(100.0*count(*) FILTER (WHERE done)/count(*))::smallint AS progress,
        array_agg(DISTINCT due_date ORDER BY due_date) FILTER (WHERE NOT done AND due_date IS NOT NULL) AS dates
      FROM items GROUP BY issue_id
    )
    UPDATE issues i SET
      checklist_progress=m.progress,checklist_due=m.dates[1],checklist_due_dates=m.dates,
      description=concat_ws(E'\\n',nullif(s.description,''),
        CASE WHEN s.number%9=0 THEN '☑' ELSE '☐' END || ' Проверить пломбы @Кладовщик',
        CASE WHEN s.number%2=0 OR s.number%9=0 THEN '☑' ELSE '☐' END || ' Сверить накладную'),
      description_doc=jsonb_build_object('type','doc','version',1,'content',
        (CASE WHEN s.description<>'' THEN jsonb_build_array(jsonb_build_object('type','paragraph','content',
          jsonb_build_array(jsonb_build_object('type','text','text',s.description)))) ELSE '[]'::jsonb END) ||
        jsonb_build_array(jsonb_build_object('type','taskList','content',jsonb_build_array(
          jsonb_build_object('type','taskItem','attrs',jsonb_build_object('localId','seal','state',
            CASE WHEN s.number%9=0 THEN 'DONE' ELSE 'TODO' END),'content',jsonb_build_array(
            jsonb_build_object('type','text','text','Проверить пломбы '),
            jsonb_build_object('type','mention','attrs',jsonb_build_object('id',s.people[1])))),
          jsonb_build_object('type','taskItem','attrs',jsonb_build_object('localId','docs','state',
            CASE WHEN s.number%2=0 OR s.number%9=0 THEN 'DONE' ELSE 'TODO' END),'content',jsonb_build_array(
            jsonb_build_object('type','text','text','Сверить накладную')))))))
    FROM source s JOIN summary m ON m.issue_id=s.id WHERE i.id=s.id`, [team, actor]);
  await pool.query(`UPDATE issues SET description_doc=jsonb_build_object('type','doc','version',1,'content',
      jsonb_build_array(jsonb_build_object('type','paragraph','content',jsonb_build_array(jsonb_build_object('type','text','text',description)))))
    WHERE number%3<>0 AND number%2=0 AND description<>''`);
  if (mode === 'fresh') for (const table of tables) await pool.query('VACUUM ANALYZE ' + table);
}

for (const mode of perfStatsModes()) test('200k issues: rich-document full text and checklist TQL meet the HTTP p95 budget (' + mode + ' statistics)', async t => {
  const f = await issueFixture(t);
  const pool = new Pool({connectionString: process.env.DATABASE_URL});
  const actor = {id: f.member.id, sysadmin: false, sessionId: ''};
  const queries: {q: string; count: number}[] = [];
  try {
    await seed(pool, f.member.id, mode);
    const truth = async (sql: string, values: unknown[] = []) => (await pool.query<{n: number}>('SELECT count(*)::int AS n FROM issues i WHERE ' + sql, values)).rows[0]!.n;
    const open = 'EXISTS (SELECT 1 FROM issue_checklist_items c WHERE c.issue_id=i.id AND NOT c.done)';
    const {rows: [larisa]} = await pool.query<{id: string}>("SELECT id FROM users WHERE name='Диспетчер Терминала'");
    const person = (id: string) => `EXISTS (SELECT 1 FROM issue_checklist_items c WHERE c.issue_id=i.id AND NOT c.done AND $1::uuid=ANY(c.assignee_ids))`
      .replace('$1', "'" + id + "'");
    queries.push(
      {q: 'description ~ "накладную"', count: await truth("description LIKE '%накладную%'")},
      {q: 'text ~ "пломбы"', count: await truth('number%3=0')},
      {q: 'checklist = open', count: await truth(open)},
      {q: 'checklist = none', count: await truth('NOT EXISTS (SELECT 1 FROM issue_checklist_items c WHERE c.issue_id=i.id)')},
      {q: 'checklist = done AND project = FLEET', count: await truth("number%9=0 AND project_id=(SELECT id FROM projects WHERE key='FLEET')")},
      {q: 'checklistAssignee = currentUser()', count: await truth(person(f.member.id))},
      {q: 'checklistAssignee = "Диспетчер Терминала"', count: await truth(person(larisa!.id))},
      {q: 'checklist = open AND checklistDue < now() ORDER BY checklistDue', count: await truth(
        'EXISTS (SELECT 1 FROM issue_checklist_items c WHERE c.issue_id=i.id AND NOT c.done AND c.due_date<now())')},
      {q: 'checklistProgress >= 50 ORDER BY checklistProgress DESC', count: await truth(
        '(SELECT floor(100.0*count(*) FILTER (WHERE c.done)/count(*)) FROM issue_checklist_items c WHERE c.issue_id=i.id HAVING count(*)>0) >= 50')},
      {q: 'checklistDue = 2030-12-25 ORDER BY checklistDue', count: await truth(
        "EXISTS (SELECT 1 FROM issue_checklist_items c WHERE c.issue_id=i.id AND NOT c.done AND c.due_date='2030-12-25')")},
      {q: 'NOT checklistDue = 2030-12-25 ORDER BY checklistDue', count: await truth(
        "NOT EXISTS (SELECT 1 FROM issue_checklist_items c WHERE c.issue_id=i.id AND NOT c.done AND c.due_date='2030-12-25')")},
      {q: 'checklistDue IS NOT EMPTY ORDER BY checklistDue', count: await truth(
        'EXISTS (SELECT 1 FROM issue_checklist_items c WHERE c.issue_id=i.id AND NOT c.done AND c.due_date IS NOT NULL)')},
    );
    assert.equal((await pool.query<{n: number}>(summaryMismatches)).rows[0]!.n, 0);
    const volume = await pool.query(`SELECT (SELECT count(*)::int FROM issues) AS issues,
      (SELECT count(*)::int FROM issues WHERE description_doc IS NOT NULL) AS documents,
      (SELECT count(*)::int FROM issue_checklist_items) AS items`);
    console.log('volume', JSON.stringify(volume.rows[0]), 'expected', JSON.stringify(queries.map(({q, count}) => [q, count])));
    assert.equal(volume.rows[0].issues, 200_000);
    const access = f.app.get(AccessService);
    const scope = {...visibleIssues(access,actor),documentIssueSql:visibleDocumentIssueRows(access,actor)?.sql};
    for (const {q} of queries) {
      const plan = compileTql(q, scope, actor.id, staticQueryFields());
      const order = plan.order.map(o => o.column + ' ' + o.direction + ' NULLS ' + o.nulls).join(',');
      for (const [kind, sql] of [['page', 'SELECT q.* FROM (' + (plan.pageSql ?? plan.sql) + ') q ORDER BY ' + order + ',id ' + plan.order.at(-1)!.direction + ' LIMIT 51'], ['count', plan.countSql]]) {
        const explain = await pool.query('EXPLAIN (ANALYZE,BUFFERS) ' + sql, plan.values);
        console.log(mode + ' ' + q + ' (' + kind + ')\n' + explain.rows.map(r => r['QUERY PLAN']).join('\n'));
      }
    }
  } finally {
    await pool.end();
  }

  const misses: string[] = [];
  for (let run = 1; run <= 3; run++) {
    const samples = queries.map(() => [] as number[]);
    for (let iteration = 0; iteration < 23; iteration++) {
      for (const [index, {q, count}] of queries.entries()) {
        const start = performance.now();
        const res = await f.request(f.member, '/query/search?' + new URLSearchParams({q, limit: '50'}));
        const body = await res.json() as {items: unknown[]; count: number; nextCursor: string | null};
        const elapsed = performance.now() - start;
        assert.equal(res.status, 200, q + ': ' + JSON.stringify(body));
        assert.equal(body.count, count, q);
        assert.equal(body.items.length, Math.min(50, count));
        if (iteration >= 3) samples[index]!.push(elapsed);
      }
    }
    for (const [index, {q}] of queries.entries()) {
      const times = samples[index]!.sort((a, b) => a - b);
      const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
      console.log('run ' + run + ' ' + mode + ' ' + q + ' HTTP p95 ' + p95.toFixed(2) + ' ms (' + times.length + ' samples)');
      if (p95 >= 300) misses.push('run ' + run + ' ' + q + ' ' + p95.toFixed(2) + ' ms');
    }
  }
  if (mode === 'stale') {
    // The upgrade probe drives its own worker until completion.
    await f.app.get(Backfills).onModuleDestroy();
    const replay = new Pool({connectionString: process.env.DATABASE_URL, max: 3});
    const {other} = await remigrate(replay, mode).finally(() => replay.end());
    assert.ok(other < 1000, 'edits of issues without a checklist must not wait for the backfill');
  }
  assert.deepEqual(misses, [], 'every HTTP p95 must stay below 300 ms');
});
