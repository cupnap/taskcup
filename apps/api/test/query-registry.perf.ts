import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import test, {type TestContext} from 'node:test';
import {tokenHash} from '../src/core';
import {QueryFields} from '../src/modules/query/fields';
import {issueFixture, response, type IssueTestUser} from './issues-fixture';
import {
  choiceNames, customOperands, fieldFixture, issueCount, selectedFieldsDataset, registryDataset, registryViewer, tableNames,
  trackedSubtasks, versionNames,
} from './query-registry-perf-fixture';
import {analyzePerfTables, perfStatsModes} from './perf-stats';
import {condition, core, data, empty, extensions, fieldToken, oneThird, projectAndActivityCases, part, quoted, scalar,
  type Condition, type Scenario} from './query-registry-cases';

import {businessQueryScenarios} from './business-query-plan-cases';
import {businessQueryTables, seedBusinessQueryFields} from './business-query-perf-fixture';
import {perfProject} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';

const businessRegistryDataset = {
  ...registryDataset,
  name: 'tqlregistrybusiness',
  sources: [...registryDataset.sources, require.resolve('./business-query-perf-fixture')],
  async build(pool: Parameters<typeof registryDataset.build>[0]) {
    await registryDataset.build(pool);
    await disablePerfAutoAnalyze(pool, businessQueryTables);
    await seedBusinessQueryFields(pool, await perfProject(pool, 'FLEET'));
  },
};

function caseRoutes(scenario: Scenario) {
  const {field, broad, negative, empty, sortable, orderBy} = scenario;
  assert.ok(broad.count !== false && broad.count >= 50_000, 'fixture must exercise a broad match: ' + field);
  const where = (clause: string) => 'project = FLEET AND (' + clause + ')';
  const order = orderBy ?? (sortable ? fieldToken(field) : undefined);
  return [
    condition(where(broad.expression) + (order ? ' ORDER BY ' + order : ''), broad.count),
    condition(where(negative.expression) + (orderBy ? ' ORDER BY ' + orderBy : ''), negative.count),
    condition(where(fieldToken(field) + ' IS EMPTY'),empty),
  ];
}

type Metadata = {name: string; operators: string[]};
async function assertRegistry(f: Awaited<ReturnType<typeof issueFixture>>, scenarios: Scenario[]) {
  // Use the full registry so a newly registered field cannot evade this
  // check by being scoped away from the viewer's projects.
  const client = await f.db.pool.connect();
  const catalog = await f.app.get(QueryFields).reader()(client).finally(() => client.release());
  const {fields: metadata} = await response<{fields: Metadata[]}>(await f.request(f.viewer,'/query/suggestions'),200);
  const registered = new Map([...catalog.values()].map(entry => [entry.quoted ? quoted(entry.name) : entry.name, entry]));
  const registeredOps = new Map(metadata.map(({name,operators}) => [name, operators]));
  assert.deepEqual([...registered.keys()].sort(),scenarios.map(({field}) => field).sort(),
    'Add broad, negation and emptiness workloads for every TQL field in the registry');
  for (const {field, sortable, empty, negative} of scenarios) {
    const entry = registered.get(field)!;
    assert.equal(sortable,entry.sort !== false && (entry.kind !== 'search' || !!entry.sort),field + ' sort');
    const operators = registeredOps.get(entry.name) ?? [];
    assert.equal(empty !== false,operators.includes('IS EMPTY'),field + ' IS EMPTY');
    const negativeOperator = / (NOT IN|!=|!~) /.exec(negative.expression)?.[1];
    if (operators.includes('!=') || operators.includes('NOT IN'))
      assert.ok(negativeOperator && negativeOperator !== '!~' && operators.includes(negativeOperator),
        field + ' must use a comparison negation');
    else if (operators.includes('!~')) assert.equal(negativeOperator,'!~',field + ' negation');
    else assert.ok(negative.expression.startsWith('NOT ('),field + ' logical negation');
  }
}

type Page = {items: unknown[]; count: number; nextCursor: string | null};
async function samplePage(f: Awaited<ReturnType<typeof issueFixture>>, route: Condition) {
  const url = '/query/search?' + new URLSearchParams({q: route.expression,limit:'50'});
  const start = performance.now();
  const res = await f.request(route.actor ?? f.viewer,url);
  const body = await res.json() as Page & {error?: {code: string}};
  const duration = performance.now() - start;
  if (route.count === false) {
    assert.equal(res.status,400,route.expression);
    assert.equal(body.error?.code,'TQL_INVALID',route.expression);
  } else {
    assert.equal(res.status,200,route.expression + ': ' + JSON.stringify(body));
    assert.equal(body.count,route.count,route.expression);
    assert.equal(body.items.length,Math.min(50,route.count),route.expression);
    assert.equal(Boolean(body.nextCursor),route.count > 50,route.expression);
  }
  return duration;
}

async function benchmark(t: TestContext, mode: string, f: Awaited<ReturnType<typeof issueFixture>>, routes: Condition[]) {
  for (const route of routes) {
    await t.test(route.expression,async () => {
      for (let warmup=0;warmup<3;warmup++) await samplePage(f,route);
      const budget = route.budget ?? 300;
      const percentiles: number[] = [];
      for (let run=1;run<=3;run++) {
        const samples: number[] = [];
        // Five quick responses already meet a conservative maximum check.
        // At the budget boundary, retain those responses and collect enough
        // samples to distinguish the 95th percentile from the maximum.
        for (let target=5;samples.length<target;) {
          const duration = await samplePage(f,route);
          samples.push(duration);
          if (duration >= budget) target = 20;
        }
        samples.sort((a,b) => a-b);
        const p95 = samples[Math.ceil(samples.length*0.95)-1]!;
        percentiles.push(p95);
        console.log(mode,'run',run,route.expression,'HTTP p95',p95.toFixed(2),'ms (' + samples.length + ' samples)');
      }
      const worst = Math.max(...percentiles);
      assert.ok(worst < budget,route.expression + ' exceeded ' + budget + ' ms, p95=' + worst.toFixed(2));
    });
  }
}

async function fieldFunctionCases(f: Awaited<ReturnType<typeof issueFixture>>) {
  const {rows: [project]} = await f.db.pool.query<{lead_id:string}>(`SELECT lead_id FROM projects WHERE key='FLEET'`);
  const auth = randomBytes(32).toString('hex');
  const owner = {id:project!.lead_id,cookie:'taskcup_session='+auth};
  await f.db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 day')",
    [owner.id,tokenHash(auth)]);
  const cases: {
    field:string; operand:string; count:number; negative:number; negativeOperand?:string; actor?:IssueTestUser;
  }[] = [
    {field:'project',operand:'projectsLeadByUser("Инспектор Накладных")',count:issueCount,negative:issueCount,
      negativeOperand:`projectsLeadByUser(${f.viewer.id})`},
    {field:'project',operand:'projectsWhereUserHasPermission("Browse Projects")',count:issueCount,negative:issueCount,
      negativeOperand:'projectsWhereUserHasPermission("Administer Projects")'},
    {field:'project',operand:'projectsWhereUserHasRole(viewer)',count:issueCount,negative:issueCount,
      negativeOperand:'projectsWhereUserHasRole(admin)'},
    {field:'type',operand:'standardIssueTypes()',count:issueCount-oneThird-trackedSubtasks,negative:oneThird+trackedSubtasks},
    {field:'type',operand:'subTaskIssueTypes()',count:oneThird+trackedSubtasks,negative:issueCount-oneThird-trackedSubtasks},
    {field:'key',operand:'linkedIssues(FLEET-2,relates)',count:part,negative:issueCount-part},
    {field:'issue',operand:'linkedWorkItems(FLEET-2,relates)',count:part,negative:issueCount-part},
    {field:'key',operand:'updatedBy("Инспектор Накладных","-365d")',count:part+oneThird+1-16_667,negative:issueCount-part-oneThird-1+16_667},
    {field:'assignee',operand:'inactiveUsers()',count:data-part,negative:part},
    {field:'issue',operand:'votedIssues()',count:part,negative:issueCount-part,actor:owner},
    {field:'issue',operand:'watchedIssues()',count:part,negative:issueCount-part,actor:owner},
  ];
  const queries: Condition[] = cases.flatMap(({field, operand, count, negative, negativeOperand, actor}) => [
    {expression:`project = FLEET AND ${field} IN ${operand} ORDER BY ${field}`, count, actor},
    {expression:`project = FLEET AND ${field} NOT IN ${negativeOperand ?? operand}`, count:negative, actor},
  ]);
  for (const period of ['Day','Week','Month','Year']) {
    for (const [edge, op, offset, opposite] of [['startOf','>','-2y','+2y'],['endOf','<','+2y','-2y']]) {
      const clause = `created ${op} ${edge}${period}("${offset}")`;
      queries.push(
        {expression:`project = FLEET AND ${clause} ORDER BY created`,count:issueCount},
        {expression:`project = FLEET AND NOT (created ${op} ${edge}${period}("${opposite}"))`,count:issueCount},
      );
    }
  }
  for (const [op, name, reverse] of [['<','currentLogin','>'],['>','lastLogin','<']]) {
    const clause = `created ${op} ${name}()`;
    queries.push(
      {expression:`project = FLEET AND ${clause} ORDER BY created`,count:issueCount},
      {expression:`project = FLEET AND NOT (created ${reverse} ${name}())`,count:issueCount},
    );
  }
  const history = ['ON startOfDay()', 'DURING (startOfDay(-1), endOfDay())'];
  for (const when of history) {
    const clause = `status WAS "В работе" ${when} BY "Инспектор Накладных"`;
    queries.push(
      {expression:`project = FLEET AND ${clause} ORDER BY status`,count:oneThird+1},
      {expression:`project = FLEET AND NOT (${clause})`,count:issueCount-oneThird-1},
    );
  }
  return queries;
}

for (const mode of perfStatsModes()) {
  test('fields and functions meet the p95 budget on 200k issues (' + mode + ')',async t => {
    const f = await issueFixture(t,undefined,selectedFieldsDataset);
    await registryViewer(f.db.pool,f.viewer.id);
    const queries = await fieldFunctionCases(f);
    await analyzePerfTables(f.db.pool,mode,tableNames);
    await t.test('function expressions',async functions => { await benchmark(functions,mode,f,queries); });
    const covered = new Set(projectAndActivityCases.map(({field}) => field));
    for (const field of [...core, ...extensions].filter(({field}) =>
      ['parent','creator','issueLinkType','votes','watchers','voter','watcher'].includes(field))) covered.add(field.field);
    for (const scenario of [...projectAndActivityCases, ...core, ...extensions].filter(({field}) => covered.has(field))) {
      await t.test(scenario.field,async field => { await benchmark(field,mode,f,caseRoutes(scenario)); });
    }
  });
  test('Every TQL field meets the p95 budget on 200k issues (' + mode + ')',async t => {
    const f = await issueFixture(t,undefined,businessRegistryDataset);
    const pool = f.db.pool;
    const custom = await fieldFixture(pool,f.viewer.id);
    const businessFields = await businessQueryScenarios(pool, (await perfProject(pool, 'FLEET')).id);
    const scenarios = [...projectAndActivityCases, ...extensions, ...core, ...businessFields, ...custom.flatMap(({kind, id, name}) => kind === 'hidden-switch' ? [] :
      [quoted(name),'cf[' + id + ']'].map(field => kind === 'select'
        ? scalar(field,customOperands[kind],oneThird+1,116_667,16_666)
        : scalar(field,customOperands[kind],part,data-part,empty)),
    )];
    await analyzePerfTables(pool,mode,[...tableNames,...businessQueryTables]);
    const counts = await pool.query<{count: number}>("SELECT count(*)::int AS count FROM issues i JOIN projects p ON p.id=i.project_id WHERE p.key='FLEET'");
    assert.equal(counts.rows[0]!.count,issueCount);
    await assertRegistry(f,scenarios);
    // One complete TQL expression per line. IDs in cf[...] are regenerated
    // with the template. The same expression is repeated for every matching
    // custom-field ID, and a mistyped selector fails the run.
    const repeatKey = (expression: string) => expression.replace(/cf\[[a-f\d-]{36}\]/gi,'cf[*]');
    const requested = new Set((process.env.TQL_PERF_CASES ?? '').split('\n').map(value => value.trim()).filter(Boolean).map(repeatKey));
    const tested = new Set<string>();
    const property = 'issue.property[dispatch].queue.hours';
    const groups = [
      {name:'lastViewed sorts the complement of personal issue history', routes:[
        {expression:'project = FLEET AND key NOT IN issueHistory() ORDER BY lastViewed DESC',count:issueCount-50,budget:250},
      ]},
      {name:'frequent full-text search has 50 ms of headroom', routes:[
        {expression:'text ~ "накладную"',count:data,budget:250},
        {expression:'project = FLEET AND text ~ "накладную"',count:data,budget:250},
      ]},
      {name:'contextual choiceOption and ordering by option name', routes:[
        condition('project = FLEET ORDER BY "Класс отправки"',issueCount),
        condition('project = FLEET AND "Класс отправки" IN choiceOption(' + quoted(choiceNames[0]) + ')',oneThird+1),
        condition('project = FLEET AND "Адрес терминала" IN cascadeOption("Испания", "Севилья") ORDER BY "Адрес терминала"',part),
      ]},
      {name:'version functions and typed issue property paths', routes:[
        condition('project = FLEET AND fixVersion IN releasedVersions()',part),
        condition('project = FLEET AND affectedVersion IN unreleasedVersions(FLEET)',data-part),
        condition('project = FLEET AND fixVersion = latestReleasedVersion(FLEET)',part),
        condition('project = FLEET AND affectedVersion = earliestUnreleasedVersion(FLEET)',data-part),
        condition('project = FLEET AND fixVersion = versionName(' + quoted(versionNames[0]) + ')',part),
        condition('project = FLEET AND ' + property + ' = 8',part),
        condition('project = FLEET AND ' + property + ' != 8',data-part),
        condition('project = FLEET AND ' + property + ' IS EMPTY',empty),
      ]},
      ...scenarios.map(scenario => ({name:scenario.field,routes:caseRoutes(scenario).map(route=>
        /^(?:formCount|openFormCount|submittedFormCount|lockedFormCount)$/.test(scenario.field) ? {...route,budget:250} : route)})),
    ];
    for (const {name,routes} of groups) {
      const selected = requested.size ? routes.filter(({expression}) => requested.has(repeatKey(expression))) : routes;
      if (!selected.length) continue;
      await t.test(name,async group => { await benchmark(group,mode,f,selected); });
      if (requested.size) for (const route of selected) tested.add(repeatKey(route.expression));
    }
    if (requested.size) assert.deepEqual(tested,requested,'Unknown TQL performance workload');
  });
}
