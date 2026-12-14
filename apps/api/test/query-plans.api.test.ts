// @dataset-cache
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import type {Pool} from 'pg';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {QueryService} from '../src/modules/query';
import {QueryFields} from '../src/modules/query/fields';
import {parseTql} from '../src/modules/query/parser';
import {queryFieldOperators} from '../src/modules/query/search';
import {issueFixture} from './issues-fixture';
import {seedPool} from './perf-datasets';
import {analyzePerfTables} from './perf-stats';
import {captureStatements, explain, isCountStatement, isPageStatement, isSearchStatement, nodes, sharedBlocks, type PlanNode, type Statement} from './query-plan-inspection';
import {crossProjectQueryDataset, planTables as tables} from './query-plan-dataset';
import {core, data, empty, extensions, fieldToken, linkCountCases, oneThird, projectAndActivityCases, part, quoted, scalar, type Scenario} from './query-registry-cases';
import {customOperands, fieldFixture, issueCount, registryBufferDataset, registryDataset, tableNames} from './query-registry-perf-fixture';
import {businessQueryFieldNames} from './business-query-plan-cases';
import {retryReviewTimeout} from './query-review-workload';
import {issueHeapBlocks, updatedPageReadBudget, updatedPageReadProblem, updatedPageShapeProblems} from './updated-page-plan-budget';

function captureQueries(t: TestContext) {
  const capture = captureStatements(t);
  return async (request: () => Promise<Response>, plansOnly = false) => {
    return (await retryReviewTimeout(async () => {
      const {result, statements} = await capture(request, plansOnly);
      return {status: result.status, body: await result.json() as {
        items?: {key: string}[]; count?: number; nextCursor?: string; error?: {code: string};
      }, statements};
    }, result => result)).last;
  };
}

function sequentialScans(plan: PlanNode, skipSubplans = false) {
  return [...nodes(plan, skipSubplans)].flatMap(node => {
    const relation = node['Relation Name'];
    // Permission alternatives can exist in the plan without touching rows.
    return node['Node Type'] === 'Seq Scan' && node['Actual Loops'] !== 0 &&
      relation && tables.some(table => table === relation) ? [relation] : [];
  });
}

async function explainWithDiagnostics(t: TestContext, pool: Pool, statements: Statement[], searchOnly = false) {
  const include = searchOnly ? isSearchStatement : undefined;
  try {
    return await explain(pool, statements, true, include);
  } catch (error) {
    for (const {statement, plan} of await explain(pool, statements, false, include)) {
      const stage = isPageStatement(statement.sql) ? 'page' : 'count or projection';
      t.diagnostic(JSON.stringify({stage, nodes: [...nodes(plan)].map(node => [
        node['Node Type'], node['Relation Name'], node['Index Name'], node['Plan Rows'], node['Subplan Name'],
        node['Index Cond'], node.Filter,
      ])}));
    }
    throw error;
  }
}

test('TQL pages use indexed visibility, field and order paths across projects', async t => {
  const f = await issueFixture(t, undefined, crossProjectQueryDataset);
  const {pool} = f.db;
  await pool.query("INSERT INTO project_members SELECT id,$1,'viewer' FROM projects WHERE key IN ('NORTH','SOUTH','PORT')", [f.viewer.id]);
  // Large gaps remain after moves and hard deletes. A bounded sort seeks past them.
  await pool.query("UPDATE issues SET number=1000000000 WHERE project_id=(SELECT id FROM projects WHERE key='PORT') AND number=1");
  const capture = captureQueries(t);
  const cases = [
    {q: 'project IN (NORTH, SOUTH) AND labels = склад ORDER BY rank', count: 47_666, boundedSort: true, labelFilter: true},
    {q: 'project = PORT AND status = "В работе" ORDER BY created DESC', count: 14_000},
    {q: 'project IN (NORTH, SOUTH) AND priority IN ("Средний", "Высокий") ORDER BY priority', count: 57_200, ordered: true},
    {q: 'project IN (NORTH, SOUTH) AND created > "2000-01-01" ORDER BY created DESC', count: 143_000, ordered: true},
    {q: 'created > "2000-01-01" ORDER BY created DESC', count: 185_000, ordered: true},
    {q: 'created > "2000-01-01" ORDER BY created ASC', count: 185_000, ordered: true},
    {q: 'project = NORTH OR project = SOUTH ORDER BY created DESC', count: 143_000, ordered: true},
    {q: 'due > "2000-01-01" ORDER BY due DESC', count: 148_000, boundedSort: true},
    {q: 'project IN (NORTH, SOUTH) AND globalText ~ "крупногабаритных"', count: 20_429, fulltext: true},
    {q: 'globalText ~ "крупногабаритных"', count: 26_429, fulltext: true},
  ];
  for (const mode of ['stale', 'fresh'] as const) {
    await analyzePerfTables(pool, mode, tables);
    for (const {q, count, ordered, boundedSort, fulltext, labelFilter} of cases) {
      await t.test(mode + ' ' + q, async probe => {
        const {status, body, statements} = await capture(() => f.request(f.viewer, '/query/search?' + new URLSearchParams({q, limit: '50'})));
        const plans = await explainWithDiagnostics(probe, pool, statements);
        const scans = plans.flatMap(({plan, statement}) => [...nodes(plan)].flatMap(node => {
          const relation = node['Relation Name'];
          if (node['Node Type'] !== 'Seq Scan' || node['Actual Loops'] === 0 || !relation ||
              !tables.some(table => table === relation)) return [];
          const queryPart = statement.sql.includes('__taskcup_cursor') ? 'page'
            : statement.sql.includes('count(*)') ? 'count' : 'validation or hydration';
          return [relation + ' in ' + queryPart + ' (loops ' + node['Actual Loops'] + ')'];
        }));
        const page = plans.find(({statement}) => statement.sql.includes('__taskcup_cursor'));
        const failures = [];
        if (status !== 200 || body.count !== count || body.items?.length !== 50 || body.items.some(({key}) => key.startsWith('VAULT-')))
          failures.push('unexpected page response ' + status + ', count=' + body.count);
        if (scans.length) failures.push('sequential scans ' + [...new Set(scans)].join(', '));
        if (!page) failures.push('missing page query');
        if (page && [...nodes(page.plan)].some(node => node['Node Type'] === 'WindowAgg'))
          failures.push('page computes the total before LIMIT');
        if (page && ordered && [...nodes(page.plan)].some(node => node['Sort Key'] &&
          node.Plans?.some(child => (child['Actual Rows'] ?? 0) > 1024)))
          failures.push('sort consumes the whole filtered result before LIMIT');
        if (page && boundedSort) {
          const sorts = [...nodes(page.plan)].filter(node => node['Sort Key'] && (node['Actual Loops'] ?? 0) > 1);
          if (!sorts.length || sorts.some(node => node.Plans?.some(child => (child['Actual Rows'] ?? 0) > 1024)))
            failures.push('computed order lacks bounded input ranges');
          if (plans.some(({statement}) => statement !== page.statement && statement.sql.includes('count(*)')))
            failures.push('count scans the issue rows again after computing the page');
        }
        if (page && fulltext && ![...nodes(page.plan)].some(node => node['Index Name'] === 'query_documents_terms'))
          failures.push('no full-text terms index');
        if (page && labelFilter && ![...nodes(page.plan)].some(node => node['Index Name'] === 'issues_by_labels' ||
          node['Relation Name'] === 'issues' && [...nodes(node, true)].some(scan => scan['Index Name'] &&
            scan['Index Cond']?.includes('project_id') && (scan['Actual Rows'] ?? Infinity) * (scan['Actual Loops'] ?? 1) <= 143_000)))
          failures.push('label filter has neither a GIN scan nor an indexed restriction to the two requested projects');
        if (statements.length > 30) failures.push('too many database statements: ' + statements.length);
        if (failures.length && page) {
          probe.diagnostic(JSON.stringify([...nodes(page.plan)].filter(node => node['Index Name'] || node['Relation Name'])
            .map(node => [node['Relation Name'], node['Index Name'], node['Index Cond'], node['Actual Rows'], node['Actual Loops']])));
        }
        assert.deepEqual(failures, []);
        if (ordered || boundedSort) {
          assert.ok(body.nextCursor);
          const next = await capture(() => f.request(f.viewer, '/query/search?' +
            new URLSearchParams({q, limit: '50', cursor: body.nextCursor!})));
          assert.equal(next.status, 200);
          assert.equal(next.body.count, count);
          assert.equal(next.body.items?.length, 50);
          const firstKeys = new Set(body.items?.map(({key}) => key));
          assert.ok(next.body.items?.every(({key}) => !firstKeys.has(key)));
        }
      });
    }
    await t.test(mode + ' saved filters use the indexed text candidate set', async () => {
      const actor = {id: f.viewer.id, sysadmin: false, sessionId: '', language: 'ru'} as const;
      const q = 'project IN (NORTH, SOUTH) AND globalText ~ "крупногабаритных"';
      const query = f.app.get(QueryService);
      const statement = await query.boardFilterSnapshot(actor, null, [q], (_client, bindRows) => {
        const values: unknown[] = [];
        const matches = bindRows(value => '$' + values.push(value));
        return Promise.resolve({sql: 'SELECT count(*)::int AS count FROM (' + matches + ') matched', values});
      });
      const {rows: [row]} = await pool.query<{count: number}>(statement.sql, statement.values);
      assert.equal(row?.count, 20_429);
      const [explained] = await explain(pool, [statement], false);
      assert.ok(explained);
      assert.deepEqual(sequentialScans(explained.plan), []);
      assert.ok([...nodes(explained.plan)].some(node => node['Index Name'] === 'query_documents_terms'));
    });
  }
});

test('TQL grant planning leaves candidate lookup to execution with stale issue statistics', async t => {
  const f = await issueFixture(t, undefined, crossProjectQueryDataset);
  const {pool} = f.db;
  await pool.query("INSERT INTO project_members SELECT id,$1,'viewer' FROM projects WHERE key IN ('NORTH','SOUTH','PORT')", [f.viewer.id]);
  const capture = captureQueries(t);
  for (const analyzePermissions of [false, true]) {
    if (analyzePermissions) await pool.query('ANALYZE projects,project_members,permission_rules,permission_levels,users');
    await t.test(analyzePermissions ? 'permission catalog analyzed' : 'permission catalog before ANALYZE', async () => {
      const q = 'created > "2000-01-01" ORDER BY created DESC';
      const {status, body, statements} = await capture(() => f.request(f.viewer, '/query/count?' + new URLSearchParams({q})));
      assert.equal(status, 200, body.error?.code);
      assert.equal(body.count, 185_000);
      const count = statements.find(({sql}) => isCountStatement(sql));
      assert.ok(count, 'missing count query');
      const calls = await maintenanceTransaction(pool, async client => {
        const candidateCalls = async () => {
          const {rows: [lookup]} = await client.query<{calls: number}>(`
            SELECT calls::int FROM pg_stat_xact_user_functions
            WHERE funcid='permission_project_candidates(uuid,boolean,text,boolean)'::regprocedure`);
          return lookup?.calls ?? 0;
        };
        await client.query("SET LOCAL track_functions='pl'");
        const before = await candidateCalls();
        await client.query('EXPLAIN (FORMAT JSON) ' + count.sql, count.values);
        return (await candidateCalls()) - before;
      });
      assert.equal(calls, 0, 'EXPLAIN without ANALYZE must not evaluate the permission candidate set');
    });
  }
});

function operatorExpression(scenario: Scenario, operator: string) {
  const field = fieldToken(scenario.field);
  const match = /^(.*?) (IN|>=|>|=|~) (.*)$/.exec(scenario.broad.expression);
  const operand = match?.[3] ?? (scenario.field === 'attachments' ? '1' : undefined);
  if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY' || operator === 'CHANGED') return field + ' ' + operator;
  assert.ok(operand, 'Add an operand for ' + scenario.field + ' ' + operator);
  if (operator === 'IN' || operator === 'NOT IN')
    return field + ' ' + operator + ' ' + (match?.[2] === 'IN' ? operand : '(' + operand + ')');
  if (match?.[2] === 'IN') {
    const where = parseTql(scenario.broad.expression).where;
    assert.ok(where?.kind === 'predicate' && where.values[0], 'Add a scalar operand for ' + scenario.field);
    const {token} = where.values[0];
    return field + ' ' + operator + ' ' + (token.kind === 'string' ? JSON.stringify(token.text) : token.text);
  }
  return field + ' ' + operator + ' ' + operand;
}

for (const historicBuffers of [true,false])
test(historicBuffers ? 'TQL retains the recorded buffer budgets for the original field matrix'
  : 'TQL retains the recorded buffer budgets for the added fields before and after ANALYZE', async t => {
  const f = await issueFixture(t, undefined, historicBuffers ? registryBufferDataset : registryDataset);
  const {pool} = f.db;
  const planner = seedPool();
  t.after(() => planner.end());
  const custom = await fieldFixture(planner, f.viewer.id);
  const scenarios = [...projectAndActivityCases, ...extensions, ...core, ...custom.flatMap(({kind, id, name}) => kind === 'hidden-switch' ? [] :
    [quoted(name), 'cf[' + id + ']'].map(field => kind === 'select'
      ? scalar(field, customOperands[kind], oneThird + 1, 116_667, 16_666)
      : scalar(field, customOperands[kind], part, data - part, empty)),
  )];
  const catalogConnection = await pool.connect();
  const catalog = await f.app.get(QueryFields).reader()(catalogConnection).finally(() => catalogConnection.release());
  const registered = new Map([...catalog.values()].map(field => [field.quoted ? quoted(field.name) : field.name, field]));
  assert.deepEqual([...registered.keys()].sort(), [...scenarios.map(({field}) => field), ...businessQueryFieldNames].sort(),
    'Add workloads for every registered TQL field');
  const capture = captureQueries(t);
  type References = Record<'stale' | 'fresh', Record<string, Record<string, [number | 'timeout', number | 'timeout']>>>;
  // PostgreSQL 17 on the previous release for the original fields and a later build for the
  // added fields. Pairs contain search and count buffers on their respective seeds.
  const loadReferences = (file: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', file), 'utf8')) as References;
  const original = loadReferences('query-plan-buffers.json');
  const references = historicBuffers ? original : loadReferences('query-plan-added-field-buffers.json');
  // A timed-out base has no figure. An exact total over the sample needs at
  // most one pass over the issue heap, which holds all 200,000 FLEET issues;
  // the same 20% covers the project index and the permission catalogue.
  const heapBlocks = await issueHeapBlocks(pool);
  const samplePass = heapBlocks * 1.2;
  const pageSize = 50;
  // One index lookup reads a metapage, a root, a leaf and a heap page. A base
  // below that is an empty relation read by a sequential scan, not a bound.
  const lookupBlocks = 4;
  // Every search counts the projects and resolves the reader's grants once,
  // even when the predicate matches nothing. This does not grow with issues.
  const permissionBlocks = 4;
  const budget = (reference: number | 'timeout') => reference === 'timeout' ? samplePass
    : Math.max(reference * 1.2, reference + lookupBlocks + permissionBlocks);
  const aliases = new Map(custom.map(({id, name}) => ['cf[' + id + ']', 'cf:' + name]));
  // The number order formerly called rank is now issueNumber. Board rank has
  // its own index, ordering semantics and plan checks.
  const referenceName = (field: string) => field === 'issueNumber' ? 'rank'
    : field === 'rank' ? 'boardRank' : aliases.get(field) ?? field;
  const selected = scenarios.filter(({field}) => Object.hasOwn(original.stale, referenceName(field)) === historicBuffers);
  const planDates = ['targetStart','Target start','targetEnd','Target end'];
  // There are no historical baselines for these fields. Bound their complete
  // operator matrix by the existing issue-heap budget in both modes.
  const fieldsWithoutHistory = new Set([...linkCountCases.map(({field}) => field), ...planDates]);
  const responseCases = new Set(['parentProject', 'worklogAuthor', 'worklogDate', 'worklogComment', '"Затронутые сборки"', ...planDates]);
  for (const mode of ['stale', 'fresh'] as const) {
    assert.deepEqual(selected.filter(({field}) => !fieldsWithoutHistory.has(field)).map(({field}) => referenceName(field)).sort(),
      Object.keys(references[mode]).sort(),
      'Preserve every recorded field and operator workload');
    await analyzePerfTables(planner, mode, tableNames);
    if (historicBuffers) await t.test(mode + ' globalText finds 50,000 comment matches through the terms index', async probe => {
      const q = 'project = FLEET AND globalText ~ "диспетчерская"';
      const result = await capture(() => f.request(f.viewer, '/query/search?' + new URLSearchParams({q, limit: '50'})));
      const lastRead = result.statements.filter(({sql}) => /^\s*(SELECT|WITH)\b/i.test(sql)).at(-1);
      const stage = lastRead?.sql.includes('__taskcup_cursor') ? 'page' :
        lastRead?.sql.includes('ts_headline') ? 'highlight' : 'query preparation';
      if (result.status !== 200) {
        const plans = await explain(planner, result.statements, false);
        const page = plans.find(({statement}) => statement.sql.includes('__taskcup_cursor'));
        if (page) probe.diagnostic(JSON.stringify([...nodes(page.plan)].filter(node => node['Relation Name'] || node['Index Name'])
          .map(node => [node['Node Type'], node['Relation Name'], node['Index Name']])));
      }
      assert.equal(result.status, 200, result.body.error?.code + ' during ' + stage);
      assert.equal(result.body.count, part);
      assert.equal(result.body.items?.length, 50);
      const plans = await explain(planner, result.statements, true);
      const page = plans.find(({statement}) => statement.sql.includes('__taskcup_cursor'));
      assert.ok(page);
      assert.deepEqual(sequentialScans(page.plan), []);
      assert.ok([...nodes(page.plan)].some(node => node['Index Name'] === 'query_documents_terms'));
      const highlight = plans.find(({statement}) => statement.sql.includes('ts_headline'));
      assert.ok(highlight);
      const commentScans = [...nodes(highlight.plan)].filter(node =>
        node['Relation Name'] === 'issue_comments' && node['Actual Loops'] !== 0);
      assert.ok(commentScans.length && commentScans.every(node =>
        (node['Index Cond'] ?? node['Recheck Cond'])?.includes('issue_id')),
      JSON.stringify(commentScans.map(node => [node['Node Type'], node['Index Name'], node['Index Cond'], node['Recheck Cond']])));
    });
    for (const scenario of selected) {
      await t.test(mode + ' ' + scenario.field, async probe => {
        const definition = registered.get(scenario.field)!;
        if (responseCases.has(scenario.field)) {
          const q = 'project = FLEET AND (' + scenario.broad.expression + ') ORDER BY ' + fieldToken(scenario.field);
          const {status, body, statements} = await capture(() => f.request(f.viewer, '/query/search?' + new URLSearchParams({q, limit: '50'})));
          const lastRead = statements.filter(({sql}) => /^\s*(SELECT|WITH)\b/i.test(sql)).at(-1)?.sql;
          const stage = lastRead?.includes('__taskcup_cursor') ? 'page' : lastRead?.includes('count(*)') ? 'total' : 'query preparation';
          if (status !== 200) {
            const plans = await explain(planner, statements, false);
            for (const {statement, plan} of plans) if (statement.sql === lastRead) probe.diagnostic(JSON.stringify(plan));
          }
          assert.equal(status, 200, body.error?.code + ' during ' + stage);
          assert.equal(body.count, scenario.broad.count);
          assert.equal(body.items?.length, 50);
          assert.ok(statements.length <= 30, 'too many database statements: ' + statements.length);
          const total = await capture(() => f.request(f.viewer, '/query/count?' + new URLSearchParams({q})));
          assert.equal(total.status, 200, total.body.error?.code + ' during independent count');
          assert.equal(total.body.count, scenario.broad.count);
          const plans = [...await explain(planner, statements, true), ...await explain(planner, total.statements, true)];
          const page = plans.find(({statement}) => statement.sql.includes('__taskcup_cursor'));
          assert.ok(page, 'missing page query');
          assert.deepEqual(plans.flatMap(({plan}) => sequentialScans(plan)), []);
          assert.ok(![...nodes(page.plan)].some(node => node['Node Type'] === 'Nested Loop' &&
            (node['Rows Removed by Join Filter'] ?? 0) * (node['Actual Loops'] ?? 0) > issueCount),
          'a nested loop repeatedly scans the candidate set');
        }
        const clauses = queryFieldOperators(definition).map(operator => [operator, operatorExpression(scenario, operator)] as const);
        if (scenario.sortable) clauses.push(['ORDER BY', scenario.broad.expression + ' ORDER BY ' + fieldToken(scenario.field)]);
        const failures: string[] = [];
        const reference = references[mode][referenceName(scenario.field)];
        if (reference) assert.deepEqual(Object.keys(reference).sort(), clauses.map(([key]) => key).sort(),
          'Capture a base plan for every operator and sort');
        else assert.ok(fieldsWithoutHistory.has(scenario.field), 'Missing field budget');
        for (const [operator, clause] of clauses) {
          const q = 'project = FLEET AND (' + clause.replace(' ORDER BY ', ') ORDER BY ') +
            (clause.includes(' ORDER BY ') ? '' : ')');
          try {
            const search = await capture(() => f.request(f.viewer, '/query/search?' + new URLSearchParams({q, limit: String(pageSize)})), true);
            const total = await capture(() => f.request(f.viewer, '/query/count?' + new URLSearchParams({q})), true);
            assert.deepEqual([search.status, total.status], [200, 200], JSON.stringify([search.body.error, total.body.error]));
            const searchPlans = await explainWithDiagnostics(probe, planner, search.statements, true);
            const totalPlans = await explainWithDiagnostics(probe, planner, total.statements, true);
            const plans = [...searchPlans, ...totalPlans];
            const page = searchPlans.find(({statement}) => isPageStatement(statement.sql));
            assert.ok(page, 'missing page query');
            assert.equal(totalPlans.length, 1, 'missing standalone count query');
            const totalBlocks = sharedBlocks(totalPlans[0]!.plan);
            const countsWithPage = /\bAS matched\b/i.test(page.statement.sql);
            const comparison = reference?.[operator];
            const separateTotal = !countsWithPage && page.plan['Actual Rows'] === pageSize + 1 &&
              comparison?.[1] !== 'timeout' ? totalBlocks : 0;
            const blocks = [sharedBlocks(page.plan) + separateTotal, totalBlocks];
            if (blocks.some((value, index) => value > (comparison ? budget(comparison[index]!) : samplePass)))
              failures.push(clause + ' buffers ' + blocks.join('/') + ' vs ' + (comparison?.join('/') ?? samplePass));
            const updatedOrder = scenario.field === 'updated' && operator === 'ORDER BY';
            if (updatedOrder) {
              const observed = searchPlans.map(({plan}) => plan);
              // The capture skips the page execution, so include the fallback
              // count a full page would request if it carried no total.
              if (!countsWithPage && page.plan['Actual Rows'] === pageSize + 1 &&
                  !searchPlans.some(({statement}) => isCountStatement(statement.sql))) observed.push(totalPlans[0]!.plan);
              failures.push(...updatedPageShapeProblems(clause, observed, pageSize));
              failures.push(...updatedPageShapeProblems(clause + ' count', [totalPlans[0]!.plan], pageSize));
              const readProblem = updatedPageReadProblem(clause, observed, updatedPageReadBudget(heapBlocks));
              if (readProblem) failures.push(readProblem);
            } else {
              assert.ok(![...nodes(page.plan)].some(node => node['Node Type'] === 'WindowAgg'), 'page computes the total before LIMIT');
            }
            // The unindexed updated predicate can read the heap once per request.
            const scans = plans.flatMap(({plan}) => sequentialScans(plan).filter(relation =>
              !(updatedOrder && relation === 'issues')));
            if (scans.length) {
              const details = plans.flatMap(({plan}) => [...nodes(plan)]
                .filter(node => node['Node Type'] === 'Seq Scan' && scans.includes(node['Relation Name'] ?? ''))
                .map(node => node['Relation Name'] + ' ' + node.Alias + ' (' + node.Filter + ')'));
              failures.push(clause + ' scans ' + [...new Set(details)].join(', '));
            }
          } catch (error) {
            failures.push(clause + ' failed: ' + String(error));
          }
        }
        assert.deepEqual(failures, []);
      });
    }
  }
});
