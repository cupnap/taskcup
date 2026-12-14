import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {Client, type Pool} from 'pg';
import type {Board, Issue, Page, QueryIssue} from '@taskcup/shared';
import {signPageCursor} from '../src/core/pagination';
import {QueryService} from '../src/modules/query';
import {issueFixture, rejected, response} from './issues-fixture';
import {issueToolClient} from './mcp-issues-client';
import {perfIssues, perfProject, seedPool} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Parent Relationship'?: string;
  'Index Cond'?: string;
  'Sort Method'?: string;
  Plans?: PlanNode[];
};
type Statement = {text: string; values: unknown[]};
type SearchPage = {items: QueryIssue[]; count: number; nextCursor: string | null};

const tables = ['issues', 'query_document_issue_rows', 'customfield_definitions', 'customfield_values',
  'projects', 'project_members', 'permission_levels'];
const fields = [
  {kind: 'textarea', name: 'Пояснение к накладной', column: 'text_value', sample:
    "repeat('Принято на складе. ', 28) || CASE WHEN n%8=0 THEN 'Ёлка' ELSE left(md5(n::text),4) END"},
  {kind: 'text', name: 'Маршрут фуры', column: 'text_value', sample:
    "CASE WHEN n%7=0 THEN 'Север' ELSE 'Терминал ' || left(md5(n::text),1) END"},
  {kind: 'select', name: 'Смена приёмки', column: 'text_value', sample: "options[1+n%2]"},
  {kind: 'date', name: 'Дата отгрузки', column: 'date_value', sample: "date '2027-01-03'+n%14"},
  {kind: 'number', name: 'Объём груза', column: 'number_value', sample: '(n%19-9)::float8/4'},
  {kind: 'user', name: 'Диспетчер', column: 'user_value', sample: 'people[1+n%2]'},
  {kind: 'labels', name: 'Маркировка груза', column: 'list_value', sample: "ARRAY['склад',left(md5(n::text),2)]"},
] as const;
const pageSize = 11;

function nodes(plan: PlanNode): PlanNode[] {
  return [plan, ...plan.Plans?.flatMap(nodes) ?? []];
}

function sharedBlocks(node: PlanNode) {
  return (node['Shared Hit Blocks'] ?? 0) + (node['Shared Read Blocks'] ?? 0);
}

function scanBlocks(node: PlanNode): number {
  // The bitmap subtree belongs to the scan. The subplans that supply its
  // parameters can separately read visibility rows and other catalogues.
  return sharedBlocks(node) - (node.Plans ?? []).reduce((total, child) => total +
    (['InitPlan', 'SubPlan'].includes(child['Parent Relationship'] ?? '')
      ? sharedBlocks(child) : sharedBlocks(child) - scanBlocks(child)), 0);
}

async function explain(pool: Pool, statement: Statement, settings: string[]) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const setting of settings) await client.query(setting);
    const {rows: [result]} = await client.query<{'QUERY PLAN': [{Plan: PlanNode}]}>(
      'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON) ' + statement.text, statement.values,
    );
    return nodes(result!['QUERY PLAN'][0].Plan);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

test('custom sort visits only matched values on every keyset page after a 200k issue import', async t => {
  const f = await issueFixture(t, undefined, perfIssues('FLEET', 200_000, 20_000));
  const {pool} = f.db;
  const fleet = await perfProject(pool, 'FLEET');
  await disablePerfAutoAnalyze(pool, tables);
  for (let n = 1; n <= 33; n++) {
    await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Осмотр груза у терминала № ' + n}), 201);
  }
  const secret = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Служебное расследование', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/SHIP-10/security', 'PUT', {levelId: secret.id}), 204);
  const options = ['Янтарная', 'Бордовая'].map(name => ({id: randomUUID(), name}));
  const seed = seedPool();
  try {
    for (const field of fields) {
      const {rows: [definition]} = await pool.query<{id: string}>(
        'INSERT INTO customfield_definitions(name,kind,options) VALUES($1,$2,$3) RETURNING id',
        [field.name, field.kind, JSON.stringify(field.kind === 'select' ? options : [])],
      );
      const batches = field.kind === 'textarea' ? 10 : 1;
      for (let batch = 0; batch < batches; batch++) {
        await seed.query(
          `INSERT INTO customfield_values(issue_id,field_id,value,${field.column})
           SELECT id,$1,to_jsonb(v.value),v.value
           FROM (SELECT id,project_id,number n FROM issues WHERE (project_id=$2 AND $3::int=0)
              OR (project_id=$4 AND number>$3 AND number<=$7)) i
           CROSS JOIN (SELECT $5::text[] AS options,$6::uuid[] AS people) inputs
           CROSS JOIN LATERAL (SELECT ${field.sample} AS value) v WHERE n%6<>1 OR ($8::boolean AND project_id=$4)`,
          [definition!.id, f.main.id, batch * 20_000, fleet.id,
            options.map(({id}) => id), [f.admin.id, f.member.id],
            field.kind === 'textarea' ? (batch + 1) * 20_000 : 4000, field.kind === 'textarea'],
        );
      }
    }
  } finally {
    await seed.end();
  }

  const query = Client.prototype.query;
  let queries: {page?: Statement; settings: string[]; selects: number} | undefined;
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const [text, values] = args as [string, unknown[] | undefined];
    if (queries && typeof text === 'string') {
      if (!queries.page && text.startsWith('SET LOCAL ')) queries.settings.push(text);
      if (text.includes('AS __taskcup_cursor') && text.includes('customfield_values')) queries.page = {text, values: values ?? []};
      if (/^\s*(SELECT|WITH)\b/i.test(text) && /\b(issues|query_document_issue_rows|customfield_values)\b/.test(text)) queries.selects++;
    }
    return (query as (...args: unknown[]) => unknown).apply(this, args);
  } as typeof query;
  t.after(() => { Client.prototype.query = query; });

  const broadOrder = {keys: [{column: 'sort0', direction: 'asc', nulls: 'last'}, {column: 'sort1', direction: 'asc', nulls: 'last'}],
    id: {column: 'id', direction: 'asc'}} as const;
  const broadQuery = 'project = FLEET ORDER BY "Пояснение к накладной", issueNumber';
  const reader = {id: f.viewer.id, sysadmin: false, guest: false, sessionId: ''};
  const search = f.app.get(QueryService);
  const broadReference = async (direction: 'ASC' | 'DESC', limit: number) => (await pool.query<{
    id: string; key: string; value: string; number: string;
  }>(`SELECT i.id,'FLEET-' || i.number AS key,v.text_value AS value,i.number::text AS number
       FROM issues i JOIN customfield_values v ON v.issue_id=i.id
       WHERE i.project_id=$1 AND v.field_id=(SELECT id FROM customfield_definitions WHERE name=$2)
       ORDER BY v.text_value ${direction},i.number ${direction} LIMIT $3`, [fleet.id, fields[0].name, limit])).rows;
  const start = await broadReference('ASC', 2 * pageSize);
  const tail = await broadReference('DESC', pageSize + 1);
  const anchor = tail.pop()!;
  const finalCursor = await signPageCursor(f.db, JSON.stringify([
    'tql', broadQuery, reader.id, reader.sessionId, reader.id, reader.sessionId, null, null, false,
  ]), broadOrder, [anchor.value, anchor.number, anchor.id], pool);

  const failures: string[] = [];
  for (const mode of ['stale', 'fresh']) {
    if (mode === 'fresh') await pool.query('ANALYZE ' + tables.join(','));
    for (const field of fields) {
      const fieldName = JSON.stringify(field.name);
      const nulls = field.kind === 'textarea' || field.kind === 'date' ? 'first' : 'last';
      const direction = field.kind === 'text' || field.kind === 'number' ? 'desc' : 'asc';
      const filter = field.kind === 'text'
        ? ` AND (NOT (${fieldName} = "Север") OR ${fieldName} IS EMPTY)` : '';
      const where = field.kind === 'textarea' ? '' : 'project = SHIP' + filter + ' ';
      const q = `${where}ORDER BY ${fieldName} ${direction} NULLS ${nulls}, issueNumber ASC`;
      const referenceValue = field.kind === 'select' ? 'o.name' : field.kind === 'user' ? 'u.name' : 'v.' + field.column;
      const {rows: expected} = await pool.query<{key: string}>(
        `SELECT 'SHIP-' || i.number AS key FROM issues i
         LEFT JOIN customfield_values v ON v.issue_id=i.id AND v.field_id=(SELECT id FROM customfield_definitions WHERE name=$2)
         LEFT JOIN users u ON u.id=v.user_value
         LEFT JOIN jsonb_to_recordset($3) AS o(id text,name text) ON o.id=v.text_value
         WHERE i.project_id=$1 AND i.security_level_id IS NULL
         ${filter ? "AND v.text_value IS DISTINCT FROM 'Север'" : ''}
         ORDER BY ${referenceValue} ${direction} NULLS ${nulls},i.number`,
        [f.main.id, field.name, JSON.stringify(options)],
      );
      let cursor: string | undefined;
      let offset = 0;
      for (let page = 1; offset < expected.length; page++) {
        const recording = {settings: [], selects: 0} as NonNullable<typeof queries>;
        queries = recording;
        const path = '/query/search?' + new URLSearchParams({q, limit: String(pageSize), ...(cursor && {cursor})});
        const result = await response<SearchPage>(await f.request(f.viewer, path), 200);
        queries = undefined;
        assert.deepEqual(result.items.map(({key}) => key), expected.slice(offset, offset + pageSize).map(({key}) => key), q);
        assert.equal(result.count, expected.length, q);
        offset += result.items.length;
        assert.equal(!!result.nextCursor, offset < expected.length, q);
        cursor = result.nextCursor ?? undefined;
        assert.ok(recording.page, q);
        assert.ok(recording.selects <= 5, 'bounded issue SQL round trips for ' + q + ': ' + recording.selects);
        const plan = await explain(pool, recording.page, recording.settings);
        const reads = plan.filter(node => node['Relation Name'] === 'customfield_values' && node['Actual Loops'] > 0);
        const rows = reads.reduce((sum, node) => sum + (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)
          + (node['Rows Removed by Index Recheck'] ?? 0)) * node['Actual Loops'], 0);
        const blocks = reads.reduce((sum, node) => sum + scanBlocks(node), 0);
        const seq = reads.some(node => node['Node Type'] === 'Seq Scan');
        const tag = `${mode} ${field.kind} page ${page}`;
        console.log(tag, {rows, blocks, seq, indexes: reads.flatMap(nodes).map(node => node['Index Name']).filter(Boolean)});
        const issueScans = plan.filter(node => ['issues', 'query_document_issue_rows'].includes(node['Relation Name'] ?? '') &&
          node['Actual Loops'] > 0);
        const fullIssueScan = issueScans.some(node => node['Node Type'] === 'Seq Scan' &&
          node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) > 200);
        if (field.kind === 'textarea' && page === 1) console.log(mode, 'issue scans', issueScans
          .map(node => [node['Node Type'], node['Actual Rows'], node['Rows Removed by Filter'], scanBlocks(node), node['Index Cond']]));
        if (rows > 4 * expected.length || blocks > 650 || seq) failures.push(`${tag}: rows=${rows}, blocks=${blocks}, seq=${seq}`);
        if (fullIssueScan) failures.push(tag + ': full issue scan for sparse candidates');
      }
    }
    await pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')", [fleet.id, f.viewer.id]);
    let cursor: string | undefined;
    for (const [label, expected] of [['first', start.slice(0, pageSize)], ['second', start.slice(pageSize)],
      ['last', tail.slice().reverse()]] as const) {
      const recording = {settings: [], selects: 0} as NonNullable<typeof queries>;
      queries = recording;
      const page = await search.page(reader, {q: broadQuery, limit: pageSize, cursor: label === 'last' ? finalCursor : cursor});
      queries = undefined;
      assert.equal(page.count, 200_000);
      assert.deepEqual(page.items.map(({key}) => key), expected.map(({key}) => key), label);
      assert.equal(!!page.nextCursor, label !== 'last');
      cursor = page.nextCursor ?? undefined;
      assert.ok(recording.page, broadQuery);
      assert.ok(recording.selects <= 5, label + ': bounded issue SQL round trips');
      const plan = await explain(pool, recording.page, recording.settings);
      const reads = plan.filter(node => node['Relation Name'] === 'customfield_values' && node['Actual Loops'] > 0);
      const indexes = reads.flatMap(nodes).filter(node => node['Index Name'] && node['Actual Loops'] > 0);
      const fullSort = plan.some(node => node['Sort Method'] && node['Sort Method'] !== 'top-N heapsort' &&
        node.Plans?.some(child => child['Actual Rows'] > 500));
      console.log(mode, 'all values', label, {
        rows: reads.map(node => node['Actual Rows']), blocks: reads.map(scanBlocks),
        indexes: indexes.map(node => [node['Index Name'], node['Actual Loops']]), fullSort,
      });
      if (reads.length !== 1 || reads[0]?.['Actual Rows'] !== 200_000 || indexes.length !== 1 ||
          indexes[0]?.['Actual Loops'] !== 1 || fullSort)
        failures.push(mode + ' all values ' + label + ': expected one index scan and a bounded sort');
    }
    await pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [fleet.id, f.viewer.id]);
  }

  await rejected(await f.request(f.outsider, '/issues/SHIP-10'), 404, 'NOT_FOUND');
  const hidden = await f.request(f.viewer, '/issues/SHIP-10');
  const missing = await f.request(f.viewer, '/issues/SHIP-100000');
  assert.equal(hidden.status, 404);
  assert.deepEqual(await hidden.json(), await missing.json());
  await rejected(await f.request(f.viewer, '/query/search?' + new URLSearchParams({q: 'ORDER BY cf[сломано]'})), 400, 'TQL_INVALID');
  assert.deepEqual(failures, []);
});

test('Jira v3, MCP, dashboards, project reports and export share custom order with native TQL', async t => {
  const f = await issueFixture(t);
  const {id: field} = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/custom-fields',
    'POST', {name: 'Номер маршрута', kind: 'text'}), 201);
  const issues: Issue[] = [];
  for (const value of ['Склад', 'Архив', 'Рейс', 'Гавань']) {
    issues.push(await response<Issue>(await f.request(f.admin, f.list, 'POST', {
      title: 'Уточнить место выдачи', extensions: {customFields: {[field]: value}},
    }), 201));
  }
  const secret = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Документы под пломбой', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + issues[1]!.key + '/security', 'PUT', {levelId: secret.id}), 204);
  const cold = await f.project('COLD');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')", [cold.id, f.viewer.id]);
  const outside = await response<Issue>(await f.request(f.admin, '/projects/' + cold.id + '/issues', 'POST', {
    title: 'Отдельный маршрут с документами',
  }), 201);
  const q = 'project = SHIP ORDER BY "Номер маршрута"';
  const expected = [issues[3]!.key, issues[2]!.key, issues[0]!.key];
  const native = await response<SearchPage>(await f.request(f.viewer, '/query/search?' + new URLSearchParams({q})), 200);
  assert.deepEqual(native.items.map(({key}) => key), expected);

  const restUrl = new URL('/rest/api/3/search?' + new URLSearchParams({jql: q, fields: 'summary'}), f.base);
  const rest = await response<{issues: {key: string}[]}>(
    await fetch(restUrl, {headers: {cookie: f.viewer.cookie}}), 200);
  assert.deepEqual(rest.issues.map(({key}) => key), expected);
  const mcp = await issueToolClient(f, f.viewer, ['read'], false);
  const first = await mcp<SearchPage>('searchIssuesUsingTql', {tql: q, limit: 2});
  const second = await mcp<SearchPage>('searchIssuesUsingTql', {tql: q, limit: 2, cursor: first.nextCursor});
  assert.equal(first.count, expected.length);
  assert.equal(second.count, expected.length);
  assert.deepEqual([...first.items, ...second.items].map(({key}) => key), expected);
  assert.equal(second.nextCursor, null);

  const widget = {id: randomUUID(), kind: 'results', column: 0, source: {kind: 'tql', q}, fields: ['key']};
  const dashboard = await response<{id: string}>(await f.request(f.viewer, '/dashboards', 'POST', {
    name: 'Маршруты на смену', columns: 1, widgets: [widget],
  }), 201);
  const data = await response<{widgets: {rows: {key: string}[]}[]}>(
    await f.request(f.viewer, '/dashboards/' + dashboard.id + '/data'), 200);
  assert.deepEqual(data.widgets[0]?.rows.map(({key}) => key), expected);
  const reports = '/projects/' + f.main.id + '/reports/saved';
  const report = await response<{id: string}>(await f.request(f.admin, reports, 'POST', {
    name: 'Маршруты по складу', layout: {widgets: [{
      id: randomUUID(), kind: 'results', name: 'Порядок отпуска', width: 'full', pageSize: 10,
      source: {kind: 'tql', q: 'ORDER BY "Номер маршрута" NULLS FIRST'},
    }]},
  }), 201);
  const reportData = await response<{widgets: {data: {rows: {key: string}[]}}[]}>(
    await f.request(f.viewer, reports + '/' + report.id + '/data'), 200);
  assert.deepEqual(reportData.widgets[0]?.data.rows.map(({key}) => key), expected);

  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [JSON.stringify([{
    name: 'Внутренние маршруты', blocks: ['export'], projectIds: [cold.id], exceptProjectIds: [], classifications: [],
  }])]);
  const download = await response<{issues: {key: string}[]}>(await f.request(f.viewer, '/query/export?' +
    new URLSearchParams({q: 'ORDER BY "Номер маршрута" NULLS FIRST', format: 'json'})), 200);
  assert.deepEqual(download.issues.map(({key}) => key), expected);
  assert.ok(!download.issues.some(({key}) => key === outside.key));

  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Маршруты для доски', q, share: {kind: 'project', id: f.main.id},
  }), 201);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Маршруты в работе', kind: 'kanban', filterId: filter.id,
  }), 201);
  const cards = await response<Page<{key: string}>>(await f.request(f.viewer, '/boards/' + board.id + '/cards'), 200);
  // Board cards use rank. The saved TQL contributes membership only.
  assert.deepEqual(new Set(cards.items.map(({key}) => key)), new Set(expected));
});

test('mixed custom sort keys keep the order and cursor of the reference query across two projects', async t => {
  const f = await issueFixture(t);
  const nextProject = await f.project('RAIL');
  await response(await f.request(f.admin, '/projects/' + nextProject.id + '/members', 'POST',
    {userId: f.viewer.id, role: 'viewer'}), 201);
  const names = ['Порядок доставки', 'Объём доставки'];
  const {rows: [label, amount]} = await f.db.pool.query<{id: string}>(`
    INSERT INTO customfield_definitions(name,kind) VALUES($1,'text'),($2,'number') RETURNING id`, names);
  for (const project of [f.main, nextProject]) {
    for (let n = 0; n < 17; n++) {
      await response(await f.request(f.admin, '/projects/' + project.id + '/issues', 'POST', {title: 'Накладная ' + n}), 201);
    }
  }
  // Hash both project and issue number to distribute ties and missing values.
  await f.db.pool.query(`
    INSERT INTO customfield_values(issue_id,field_id,value,text_value,number_value)
    SELECT id,$1::uuid,to_jsonb(route),route,NULL FROM (
      SELECT id,(ARRAY['Архив','Депо','Ельник','Терминал'])[1+get_byte(hash,0)%5] AS route
      FROM (SELECT id,decode(md5(project_id::text||number),'hex') AS hash FROM issues) i
    ) r WHERE route IS NOT NULL
    UNION ALL
    SELECT id,$2::uuid,to_jsonb(volume),NULL,volume FROM (
      SELECT id,(get_byte(decode(md5(number||project_id::text),'hex'),0)%9-4)::float8/2 AS volume FROM issues
    ) v WHERE volume<>-2`, [label!.id, amount!.id]);
  const {rows: expected} = await f.db.pool.query<{id: string}>(`
    SELECT i.id FROM issues i JOIN projects p ON p.id=i.project_id
    LEFT JOIN customfield_values route ON route.issue_id=i.id AND route.field_id=$1
    LEFT JOIN customfield_values amount ON amount.issue_id=i.id AND amount.field_id=$2
    WHERE i.project_id=ANY($3) AND (route.text_value<>'Архив' OR amount.number_value IS NULL)
    ORDER BY route.text_value DESC NULLS FIRST,amount.number_value ASC NULLS LAST,
      p.key||'-'||i.number DESC,i.id DESC`, [label!.id, amount!.id, [f.main.id, nextProject.id]]);
  const q = '(NOT "Порядок доставки" = "Архив" OR "Объём доставки" IS EMPTY) ' +
    'ORDER BY "Порядок доставки" DESC NULLS FIRST, "Объём доставки" ASC NULLS LAST, key DESC';
  assert.ok(expected.length > 3, 'the reference query needs more than one page');
  let cursor: string | null = null;
  for (let offset = 0; offset < expected.length; offset += 3) {
    const page: SearchPage = await response(await f.request(f.viewer, '/query/search?' + new URLSearchParams({
      q, limit: '3', ...(cursor && {cursor}),
    })), 200);
    assert.deepEqual(page.items.map(({id}) => id), expected.slice(offset, offset + 3).map(({id}) => id));
    assert.equal(page.count, expected.length);
    assert.equal(!!page.nextCursor, offset + 3 < expected.length);
    cursor = page.nextCursor;
  }
});
