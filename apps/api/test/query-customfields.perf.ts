import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {Issue, Page} from '@taskcup/shared';
import test from 'node:test';
import {QueryService} from '../src/modules/query';
import {issueFixture, response} from './issues-fixture';
import {perfIssues, perfProject, seedPool} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues', 'customfield_definitions', 'customfield_values', 'projects', 'project_members',
  'customfield_contexts', 'customfield_configurations', 'customfield_configuration_rules', 'customfield_schemes', 'customfield_project_schemes'];
const titles = ['Вес груза', 'Паллеты', 'Объём кузова', 'Регион погрузки', 'Участок парка',
  'Накладная', 'Уточнение экспедитора', 'Объём тары', 'Километраж', 'Акт приёмки'];

for (const mode of perfStatsModes()) {
  test('200k TQL issues with 10 custom fields meet HTTP p95 <300 ms (' + mode + ' statistics)', async (t) => {
    const f = await issueFixture(t, undefined, perfIssues('FLEET', 200_000));
    const pool = f.db.pool;
    await disablePerfAutoAnalyze(pool, tables);
    const project = await perfProject(pool, 'FLEET');
    await pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project.id, f.viewer.id]);
    const fieldIds: string[] = [];
    const seed = seedPool();
    try {
      for (const [i, name] of titles.entries()) {
        const kind = i === 3 || i === 4 ? 'labels' : [5, 6, 9].includes(i) ? 'text' : 'number';
        const {rows: [field]} = await pool.query<{id: string}>(
          'INSERT INTO customfield_definitions(name,kind,owner_project_id) VALUES($1,$2,$3) RETURNING id',
          [name, kind, project.id],
        );
        fieldIds.push(field!.id);
        const value = kind === 'number' ? 'i.number::float8+$3::int/100.0' : kind === 'labels'
          ? "ARRAY[CASE WHEN i.number%997=0 THEN 'северный терминал' ELSE 'городской склад' END,'доставка']"
          : "CASE WHEN i.number%997=0 THEN 'Срочная накладная экспедитора ' ELSE 'Типовой маршрут прошёл проверку ' END||i.number";
        const column = {number: 'number_value', labels: 'list_value', text: 'text_value'}[kind];
        const inserted = await seed.query(
          `INSERT INTO customfield_values(issue_id,field_id,value,${column})
           SELECT i.id,$1,to_jsonb(v.value),v.value FROM issues i CROSS JOIN LATERAL
           (SELECT ${value} AS value) v WHERE i.project_id=$2`,
          kind === 'number' ? [field!.id, project.id, i] : [field!.id, project.id],
        );
        assert.equal(inserted.rowCount, 200_000, name);
      }
    } finally {
      await seed.end();
    }
    const parent = {id: randomUUID(), name: 'Испания'};
    const child = {id: randomUUID(), name: 'Севилья', parentId: parent.id};
    const terminals = [
      [parent, child],
      ...([['Греция', 'Салоники'], ['Румыния', 'Констанца'], ['Сербия', 'Ниш'], ['Хорватия', 'Риека']] as const)
        .map(([country, city]) => {
          const id = randomUUID();
          return [{id, name: country}, {id: randomUUID(), name: city, parentId: id}];
        }),
    ];
    const {rows: [cascade]} = await pool.query<{id: string}>(
      "INSERT INTO customfield_definitions(name,kind,owner_project_id) VALUES('Адрес терминала','cascade',$1) RETURNING id",
      [project.id],
    );
    await pool.query(
      "INSERT INTO customfield_contexts(field_id,name,options) VALUES($1,'Европейская доставка',$2)",
      [cascade!.id, JSON.stringify(terminals.flat())],
    );
    const cascadeSeed = seedPool();
    const {rowCount} = await cascadeSeed.query(
      `INSERT INTO customfield_values(issue_id,field_id,value,list_value)
       SELECT i.id,$1,to_jsonb(terminal.ids),terminal.ids
       FROM issues i JOIN jsonb_to_recordset($2) AS terminal(position int,ids text[])
       ON terminal.position=CASE WHEN i.number%997=0 THEN 0 ELSE 1+i.number%$4::int END
       WHERE i.project_id=$3`,
      [cascade!.id, JSON.stringify(terminals.map((items, position) => ({position, ids: items.map(item => item.id)}))),
        project.id, terminals.length - 1],
    ).finally(() => cascadeSeed.end());
    assert.equal(rowCount, 200_000);
    const {rows: [configuration]} = await pool.query<{id: string}>(
      "INSERT INTO customfield_configurations(name) VALUES('Сводка парка') RETURNING id",
    );
    await pool.query('INSERT INTO customfield_configuration_rules(configuration_id,field_id,hidden) VALUES($1,$2,true)',
      [configuration!.id, fieldIds.at(-1)]);
    await pool.query(
      `WITH scheme AS (
         INSERT INTO customfield_schemes(name,default_configuration_id) VALUES('Транспорт',$2) RETURNING id
       ) INSERT INTO customfield_project_schemes(project_id,scheme_id) SELECT $1,id FROM scheme`,
      [project.id, configuration!.id],
    );
    await analyzePerfTables(pool, mode, tables);
    const queries = [
      {q: 'project = FLEET AND "Вес груза" >= 199800.5 ORDER BY "Вес груза" DESC', index: 'customfield_number'},
      {q: '"Регион погрузки" = "северный терминал"', index: 'customfield_list'},
      {q: '"Уточнение экспедитора" ~ "срочная накладная экспедитора"', index: 'customfield_contains'},
      {q: '"Адрес терминала" IN cascadeOption("Испания", "Севилья") ORDER BY "Адрес терминала"', index: 'customfield_list'},
    ];
    const actor = {id: f.viewer.id, sysadmin: false, sessionId: ''};
    for (const {q, index} of queries) {
      await f.app.get(QueryService).exportSnapshot(actor, q, async (client, plan) => {
        const sort = plan.order.map(({column, direction, nulls}) => column + ' ' + direction + ' NULLS ' + nulls);
        for (const [kind, sql] of [
          ['page', 'SELECT * FROM (' + plan.sql + ') q ORDER BY ' + [...sort, 'id'].join(',') + ' LIMIT 51'],
          ['count', plan.countSql],
        ] as const) {
          const result = await client.query<{'QUERY PLAN': string}>('EXPLAIN (ANALYZE, BUFFERS) ' + sql, plan.values);
          const explain = result.rows.map((row) => row['QUERY PLAN']).join('\n');
          console.log(mode, kind, q, '\n' + explain);
          assert.ok(explain.includes(index), index + ' missing from ' + kind + ' plan');
        }
      });
    }
    const list = '/projects/' + project.id + '/issues?limit=50';
    const card = '/issues/' + project.key + '-' + project.lastNumber;
    const routes = [
      {label: 'список', route: list, budget: 300, verify: (data: Page<Issue>) => {
        assert.equal(data.items.length, 50);
        assert.ok(data.nextCursor);
        assert.ok(data.items.every((issue) => !Object.hasOwn(issue.extensions?.customFields as object, fieldIds.at(-1)!)));
      }},
      {label: 'карточка', route: card, budget: 100, verify: (data: Issue) => {
        assert.equal(data.key, project.key + '-' + project.lastNumber);
        assert.ok(!Object.hasOwn(data.extensions?.customFields as object, fieldIds.at(-1)!));
      }},
    ] as const;
    for (let run = 1; run <= 3; run++) {
      for (const entry of routes) {
        const samples: number[] = [];
        for (let n = 0; n < 23; n++) {
          const start = performance.now();
          const result = await f.request(f.viewer, entry.route);
          if (entry.label === 'список') entry.verify(await response<Page<Issue>>(result, 200));
          else entry.verify(await response<Issue>(result, 200));
          if (n >= 3) samples.push(performance.now() - start);
        }
        samples.sort((a, b) => a - b);
        const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
        console.log(mode, 'run', run, entry.label, 'HTTP p95', p95.toFixed(2), 'ms');
        assert.ok(p95 < entry.budget, entry.label + ' exceeded ' + entry.budget + ' ms');
      }
      for (const {q} of queries) {
        const samples: number[] = [];
        for (let n = 0; n < 23; n++) {
          const start = performance.now();
          const data = await response<{items: unknown[]; count: number; nextCursor: string | null}>(
            await f.request(f.viewer, '/query/search?' + new URLSearchParams({q, limit: '50'})), 200,
          );
          const elapsed = performance.now() - start;
          assert.equal(data.count, 200, q);
          assert.equal(data.items.length, 50, q);
          assert.ok(data.nextCursor, q);
          if (n >= 3) samples.push(elapsed);
        }
        samples.sort((a, b) => a - b);
        const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
        console.log(mode, 'run', run, q, 'HTTP p95', p95.toFixed(2), 'ms');
        assert.ok(p95 < 300, q + ' exceeded 300 ms');
      }
    }
  });
}
