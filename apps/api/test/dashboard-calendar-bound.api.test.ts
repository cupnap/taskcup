import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { Client, type QueryResult } from 'pg';
import type { Dashboard, DashboardWidgetData } from '@taskcup/shared';
import { seedPerfIssues } from '../src/seed-perf';
import { issueFixture, response } from './issues-fixture';
import { seedPool } from './perf-datasets';

type Plan = {
  'Node Type': string;
  'Relation Name'?: string;
  'Subplan Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  Plans?: Plan[];
};

function plans(node: Plan): Plan[] {
  return [node, ...(node.Plans ?? []).flatMap(plans)];
}

function captureCalendarPlans(t: TestContext) {
  const traces: Plan[] = [];
  const query = Client.prototype.query as (sql: string, values?: unknown[]) =>
    Promise<QueryResult<{ 'QUERY PLAN': { Plan: Plan }[] }>>;
  const original = Client.prototype.query;
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const [sql, values] = args;
    // Measure the calendar statement in the same visibility and time-zone snapshot.
    if (typeof sql === 'string' && sql.includes('WITH RECURSIVE calendar_custom_days')) {
      return query.call(this, 'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON) ' + sql,
        values as unknown[]).then(result => {
        traces.push(result.rows[0]!['QUERY PLAN'][0]!.Plan);
        return query.call(this, sql, values as unknown[]);
      });
    }
    return (original as (...input: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  t.after(() => { Client.prototype.query = original; });
  return traces;
}

test('Custom calendar switches to the source when other projects exhaust its date candidate budget', async t => {
  await customCalendarOverflow(t, false);
});

test('Custom calendar keeps a retained issue beyond the project counter across overflow', async t => {
  await customCalendarOverflow(t, true);
});

async function customCalendarOverflow(t: TestContext, staleCounter: boolean) {
  const f = await issueFixture(t);
  const seed = seedPool();
  const sourceSize = 1_200;
  const zone = 'America/Los_Angeles';
  const retainedNumber = sourceSize + 1;
  const {rows: fields} = await f.db.pool.query<{id: string; kind: 'date' | 'datetime'}>(
    `INSERT INTO customfield_definitions(name,kind) VALUES ('Дата приёмки','date'),('Время приёмки','datetime')
     RETURNING id,kind`,
  );
  let source: string;
  try {
    await seed.query('ALTER TABLE customfield_values SET (autovacuum_enabled=false)');
    await seed.query('ANALYZE issues,customfield_values');
    const project = await seedPerfIssues(seed, 'DOCK', sourceSize, {analyze: false});
    source = project.id;
    const crowded = await seedPerfIssues(seed, 'FREIGHT', 2_400, {analyze: false});
    await seed.query(`INSERT INTO project_members VALUES ($1,$3,'member'),($2,$3,'member')`,
      [source, crowded.id, f.member.id]);
    if (staleCounter) await seed.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT project_id,$2,type_id,status_id,priority_id,'Восстановленная задача №1201',author_id
      FROM issues WHERE project_id=$1 AND number=1`, [source, retainedNumber]);
    await seed.query(`INSERT INTO customfield_values(issue_id,field_id,value,date_value,time_value)
      SELECT i.id,field.id,CASE WHEN field.kind='date' THEN to_jsonb(d.day)
        ELSE to_jsonb(d.day::timestamp AT TIME ZONE $4) END,
        CASE WHEN field.kind='date' THEN d.day END,
        CASE WHEN field.kind='datetime' THEN d.day::timestamp AT TIME ZONE $4 END
      FROM issues i CROSS JOIN customfield_definitions field CROSS JOIN LATERAL (
        SELECT CASE WHEN i.project_id=$1 AND i.number<=12 THEN date '2037-01-03'
                    WHEN i.project_id=$2 OR i.number<=15 OR i.number=$5 THEN date '2037-01-05'
                    ELSE date '2037-01-09' END AS day
      ) d WHERE i.project_id IN ($1,$2) AND field.id=ANY($3::uuid[])`,
    [source, crowded.id, fields.map(({id}) => id), zone, retainedNumber]);
  } finally {
    await seed.end();
  }
  await f.db.pool.query('UPDATE users SET time_zone=$2 WHERE id=$1', [f.member.id, zone]);
  const widgets = fields.map(field => ({
    id: randomUUID(), column: 0, kind: 'calendar', dateField: 'cf[' + field.id + ']', includeVersions: false,
    source: {kind: 'tql', q: 'project = DOCK AND statusCategory = in_progress'},
  }));
  const dashboard = await response<Dashboard>(await f.request(f.member, '/dashboards', 'POST',
    {name: 'Окно приёмки на складе', widgets}), 201);
  const traces = captureCalendarPlans(t);
  const differences: string[] = [];
  for (const [index, field] of fields.entries()) {
    const day = field.kind === 'date' ? 'v.date_value' : '(v.time_value AT TIME ZONE $3)::date';
    const {rows: expected} = await f.db.pool.query<{id: string; day: string; number: number}>(`
      SELECT i.id,${day}::text AS day,i.number FROM issues i
      JOIN issue_statuses s ON s.id=i.status_id
      JOIN customfield_values v ON v.issue_id=i.id AND v.field_id=$2
      WHERE i.project_id=$1 AND s.category='in_progress' AND ${day}>=date '2037-01-01' AND ${day}<date '2037-02-01'
      ORDER BY ${day},i.number,i.id LIMIT 201`, [source, field.id, ...(field.kind === 'datetime' ? [zone] : [])]);
    const url = '/dashboards/' + dashboard.id + '/widgets/' + widgets[index]!.id + '?month=2037-01';
    const data = await response<DashboardWidgetData>(await f.request(f.member, url), 200);
    if (staleCounter) {
      const retained = expected.slice(0, 200).find(row => row.number === retainedNumber);
      assert.ok(retained, 'The SQL oracle includes the retained issue');
      if (!data.rows.some(row => row.id === retained.id)) {
        differences.push(field.kind);
        continue;
      }
    }
    assert.deepEqual(data.rows.map(({id, day}) => ({id, day})), expected.slice(0, 200).map(({id, day}) => ({id, day})));
    assert.equal(data.truncated, expected.length > 200);
    assert.deepEqual([...new Set(data.rows.map(row => row.day))], ['2037-01-03', '2037-01-05', '2037-01-09']);
    const trace = traces[index];
    assert.ok(trace, 'calendar plan includes its indexed date candidate worker');
    const operations = plans(trace).filter(node => node['Actual Loops'] > 0);
    const capped = operations.find(node => node['Subplan Name'] === 'CTE calendar_custom_day_values');
    assert.ok(capped && capped['Node Type'] === 'Limit');
    const scanned = capped['Actual Rows'] * capped['Actual Loops'];
    assert.ok(Math.abs(scanned - sourceSize) <= capped['Actual Loops'] + 1, `bounded candidate scan read ${scanned} rows`);
    assert.ok(!operations.some(node => node['Relation Name'] === 'issues' && node['Node Type'] === 'Seq Scan'));
    t.diagnostic(`${field.kind}: retained ${data.rows.length} rows across the overflow day, read ${scanned} date candidates`);
  }
  assert.deepEqual(differences, [], 'Calendar includes retained issues for both custom field types');
}
