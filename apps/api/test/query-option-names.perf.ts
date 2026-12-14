import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { issueFixture, response } from './issues-fixture';
import { perfIssues, perfProject } from './perf-datasets';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const tables = ['issues', 'projects', 'project_members', 'customfield_definitions', 'customfield_contexts', 'customfield_values'];
const queries = [
  {q: 'project = FLEET ORDER BY "Класс отправки"', count: 200_000},
  {q: 'project = FLEET AND "Класс отправки" IN choiceOption("Альфа")', count: 66_666},
  {q: 'project = FLEET AND "Класс отправки" = "Альфа" ORDER BY "Класс отправки"', count: 66_666},
];

for (const mode of perfStatsModes()) {
  test('context choices sort and filter 200k issues within 300 ms (' + mode + ')', async t => {
    const f = await issueFixture(t, undefined, perfIssues('FLEET', 200_000));
    const pool = f.db.pool;
    await disablePerfAutoAnalyze(pool, tables);
    const project = await perfProject(pool, 'FLEET');
    await pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project.id, f.viewer.id]);
    const options = ['Альфа', 'Бета', 'Гамма'].map(name => ({id: randomUUID(), name}));
    const {rows: [field]} = await pool.query<{id: string}>(
      "INSERT INTO customfield_definitions(name,kind) VALUES('Класс отправки','select') RETURNING id",
    );
    await pool.query("INSERT INTO customfield_contexts(field_id,name,project_ids,options) VALUES($1,'Парк',$2,$3)",
      [field!.id, [project.id], JSON.stringify(options)]);
    await pool.query(
      `INSERT INTO customfield_values(issue_id,field_id,value,text_value)
       SELECT i.id,$1,to_jsonb(($2::text[])[1+i.number%3]),($2::text[])[1+i.number%3]
       FROM issues i WHERE i.project_id=$3`, [field!.id, options.map(({id}) => id), project.id],
    );
    await analyzePerfTables(pool, mode, tables);
    const failures: string[] = [];
    for (let run = 1; run <= 3; run++) {
      for (const {q, count} of queries) {
        const samples: number[] = [];
        for (let n = 0; n < 23; n++) {
          const start = performance.now();
          const res = await response<{items: unknown[]; count: number; nextCursor: string | null}>(
            await f.request(f.viewer, '/query/search?' + new URLSearchParams({q, limit: '50'})), 200,
          );
          if (n >= 3) samples.push(performance.now() - start);
          assert.equal(res.count, count, q);
          assert.equal(res.items.length, 50, q);
          assert.ok(res.nextCursor, q);
        }
        const result = samples.sort((a, b) => a - b)[18]!;
        console.log(mode, 'run', run, q, 'p95', result.toFixed(2), 'ms');
        if (result >= 300) failures.push(q + ' ' + result.toFixed(2));
      }
    }
    assert.deepEqual(failures, []);
  });
}
