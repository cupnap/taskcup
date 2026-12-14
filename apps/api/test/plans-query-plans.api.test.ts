import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board, Issue, Plan, PlanCapacity, PlanDependency, PlanWorkSummary} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables} from './perf-stats';
import {insideProjects, outsideProjects, plansInstance, plansInstanceTables} from './plans-instance-dataset';
import {analyzedPlan, captureQueries, planNodes, type PlanNode} from './query-plans';

const describe = (node:PlanNode) => [node['Node Type'],node['Relation Name'],node['Index Name'],
  'loops=' + node['Actual Loops'],'rows=' + node['Actual Rows']].filter(Boolean).join(' ');

function relationIndexes(node:PlanNode) {
  const paths = node['Node Type'] === 'Bitmap Heap Scan' ? planNodes(node) : [node];
  return paths.flatMap(path => path['Index Name'] ? [path['Index Name']] : []);
}

const unboundedIssueRange = (node:PlanNode) => node['Relation Name'] === 'issues' &&
  node['Actual Rows'] > 1_000 && !/project_id/.test(node['Index Cond'] ?? node['Recheck Cond'] ?? '');
const sharedBlocks = (node:PlanNode) => (node['Shared Hit Blocks'] ?? 0) + (node['Shared Read Blocks'] ?? 0);

for (const statistics of ['stale','fresh'] as const) test('Plans hot paths keep bounded query plans with ' + statistics + ' statistics', async t => {
  const f = await issueFixture(t,undefined,plansInstance);
  const keys = [...outsideProjects,...insideProjects].map(([key]) => key);
  await f.db.pool.query(
    `INSERT INTO project_members(project_id,user_id,role) SELECT id,$1::uuid,'admin' FROM projects WHERE key=ANY($3::text[])
     UNION ALL SELECT id,$2::uuid,'member' FROM projects WHERE key=ANY($3::text[])`,[f.admin.id,f.member.id,keys]);
  const {rows} = await f.db.pool.query<{id:string;key:string}>('SELECT id,key FROM projects WHERE key=ANY($1::text[])',[keys]);
  const project = new Map(rows.map(({id,key}) => [key,id]));
  const create = async (name:string, sources:Plan['sources'], exclusions?:Partial<Plan['exclusions']>, capacity = true) => {
    const plan = await response<Plan>(await f.request(f.member,'/plans','POST',{name,sources,exclusions}),201);
    if (!capacity) return '/plans/' + plan.id;
    const team = {id:randomUUID(),name:'Сменная бригада',teamId:null,boardId:null,unit:'points',capacity:100,members:8,iterationDays:14};
    const iteration = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Терминал',start:'2029-01-01',end:'2029-12-31',capacity:null};
    await response(await f.request(f.member,'/plans/' + plan.id + '/planning','PUT',{
      version:1,teams:[team],iterations:[iteration],allocations:[],releases:[],
    }),200);
    return '/plans/' + plan.id;
  };
  const projects = (...names:string[]) => names.map(name => ({kind:'project' as const,id:project.get(name)!}));
  const board = async (key:string) => {
    const {id} = await response<Board>(await f.request(f.admin,'/projects/' + project.get(key) + '/boards','POST',{
      name:'Доска склада ' + key,kind:'scrum',
    }),201);
    return {kind:'board' as const,id};
  };
  const warehouseBoard = await board('PLANA');
  const direct = [
    {size:3_000,path:await create('Приёмка',projects('SMALLC'))},
    {size:16_000,path:await create('Склад и доставка',projects('PLANA','PLANB'))},
    {size:28_000,path:await create('Склад и терминалы',projects('PLANA','PLANB','SMALLC','PLANEXT'))},
    {size:50_000,path:await create('Порт',projects('HARBOR'))},
    {size:100_000,path:await create('Порт и грузы',projects('HARBOR','CARGO'))},
    {size:9_000,path:await create('Доска склада',[warehouseBoard]),board:true},
    {size:59_000,path:await create('Доска и порт',[warehouseBoard,...projects('HARBOR')]),board:true},
  ];
  const {rows:statuses} = await f.db.pool.query<{id:string}>(
    'SELECT DISTINCT status_id AS id FROM issues WHERE project_id=ANY($1::uuid[])',
    [[project.get('HARBOR'),project.get('CARGO'),project.get('PLANA')]]);
  const exclusions = {statusIds:statuses.map(({id}) => id)};
  const excluded = await create('Исключённые грузы',projects('HARBOR','CARGO'),exclusions);
  const excludedBoard = await create('Исключённые грузы с доски',[warehouseBoard,...projects('HARBOR')],exclusions);
  const noIterations = await create('Порт без итераций',projects('HARBOR','CARGO'),undefined,false);
  await analyzePerfTables(f.db.pool,statistics,plansInstanceTables);
  const plans = async <T = {items?:PlanDependency[];nextCursor?:string|null}>(url:string,label:string,maxQueries:number) => {
    let result:Response|undefined;
    const captured = await captureQueries('taskcup-tql',async () => {
      result = await f.request(f.member,url);
    });
    if (!captured.length || captured.length > maxQueries) problems.push(label + ': ' + captured.length + ' queries');
    const roots:PlanNode[] = [];
    for (const query of captured) {
      if (query.settings.some(setting => /^SET LOCAL enable_seqscan\s*=\s*off/i.test(setting)))
        forcedScans.add(label);
      if (/\b(issues|issue_links|release_issue_versions|issue_history|comments|worklogs)\b/.test(query.sql))
        roots.push(await analyzedPlan(f.db.pool,query,true));
    }
    const nodes = roots.flatMap(planNodes);
    if (result?.status !== 200) t.diagnostic(url + ': ' + JSON.stringify(nodes.filter(node =>
      node['Relation Name'] && (node['Actual Loops'] > 1 || relations.has(node['Relation Name']))).map(describe)));
    const body = await response<T>(result!,200);
    return {nodes,roots,body,queries:captured.length};
  };
  const problems:string[] = [];
  const forcedScans = new Set<string>();
  const report = (label:string, nodes:PlanNode[]) => problems.push(...nodes.map(node => label + ': ' + describe(node)));

  const relations = new Set(['issues','issue_links','release_issue_versions','issue_history','comments','worklogs']);
  const endpoints = ['/summary','/items?limit=50','/items?limit=50&showCompleted=false','/items?limit=100','/items?limit=50&sort=targetEnd','/items?limit=50&sort=status',
    '/capacity','/dependencies?limit=50'];
  for (const {size,path,board:fromBoard} of direct) {
    const maxQueries = fromBoard ? 22 : 20;
    for (const endpoint of size < 50_000 ? [...endpoints,'/dependencies?limit=100'] : endpoints) {
      const label = size + endpoint;
      const observed = await plans(path + endpoint,label,maxQueries);
      const nodes = observed.nodes.filter(node => node['Actual Loops'] > 0);
      report(label,nodes.filter(node => relations.has(node['Relation Name'] ?? '') &&
        node['Node Type'] === 'Seq Scan'));
      report(label + ' repeated issue scan',nodes.filter(node => node['Relation Name'] === 'issues' &&
        node['Actual Loops'] > 1 && node['Actual Loops'] * node['Actual Rows'] > 2 * size));
      report(label + ' non-project issue range',nodes.filter(unboundedIssueRange));
      // A summary resolves each materialized set once; rescanning it per endpoint is quadratic.
      if (endpoint === '/summary') report(label + ' repeated set scan',nodes.filter(node => node['Node Type'] === 'CTE Scan' &&
        node['Actual Loops'] > 1 && node['Actual Rows'] >= 1000 && node['Actual Loops'] * node['Actual Rows'] > 2 * size));
      for (const relation of ['issues','issue_links','release_issue_versions']) {
        const used = nodes.filter(node => node['Relation Name'] === relation);
        if (used.length && !used.some(node => relationIndexes(node).length)) problems.push(label + ': no ' + relation + ' index');
      }
      const indexes = new Set(nodes.flatMap(node => relations.has(node['Relation Name'] ?? '') ? relationIndexes(node) : []));
      t.diagnostic(label + ': ' + observed.queries + ' queries, ' + [...indexes].join(', '));
      if (size === 100_000 && endpoint === '/summary') {
        // This flat plan has dated releases and dependencies on practically every issue.
        // Each candidate needs only one lookup for its release dates, including link endpoints.
        const {rows:[fallback]} = await f.db.pool.query<{count:number}>(`
          SELECT count(*)::int AS count FROM issues i LEFT JOIN board_sprints s ON s.id=i.board_sprint_id
          WHERE i.project_id=ANY($1::uuid[]) AND
            (coalesce(i.target_start,i.start_date,s.start_date) IS NULL OR coalesce(i.target_end,i.due_date,s.end_date) IS NULL)`,
        [[project.get('HARBOR'),project.get('CARGO')]]);
        const probes = nodes.filter(node => node['Relation Name'] === 'release_issue_versions')
          .reduce((sum,node) => sum + node['Actual Loops'],0);
        t.diagnostic(label + ': ' + probes + ' release membership probes for ' + fallback!.count + ' fallback candidates');
        if (probes > fallback!.count) problems.push(label + ': duplicate release date lookups');
      }
      if (size >= 50_000 && endpoint.startsWith('/items?limit=50') && !endpoint.includes('&sort=')) {
        assert.equal(observed.body.items?.length,50,label);
        const buffers = observed.roots.reduce((sum,node) => sum + sharedBlocks(node),0);
        const largest = Math.max(...nodes.filter(node => node['Relation Name'] === 'issues').map(node => node['Actual Rows']));
        t.diagnostic(label + ': ' + buffers + ' buffers, largest issue scan ' + largest + ' rows');
        if (buffers > 25_000) problems.push(label + ': ' + buffers + ' buffers');
        if (largest > 1000) problems.push(label + ': largest issue scan ' + largest + ' rows');
      }
      report(label + ' version membership outside plan',nodes.filter(node =>
        node['Relation Name'] === 'release_issue_versions' && !/issue_id/.test(node['Index Cond'] ?? node['Recheck Cond'] ?? '')));
      report(label + ' link membership outside plan',nodes.filter(node =>
        node['Relation Name'] === 'issue_links' && node['Actual Rows'] > 1 &&
        !/source_id|plan_source_project_id/.test(node['Index Cond'] ?? node['Recheck Cond'] ?? '')));
      if (endpoint.includes('&sort=') && size >= 50_000) {
        const sorts = nodes.filter(node => node['Node Type'] === 'Sort' && (node.Plans?.[0]?.['Actual Rows'] ?? 0) > 500);
        for (const sort of sorts) if (sort['Sort Method'] !== 'top-N heapsort')
          problems.push(label + ': full sort (' + sort['Sort Method'] + ')');
        t.diagnostic(label + ': ' + sorts.map(sort => sort['Sort Method']).join(', '));
      }
      if (endpoint.startsWith('/dependencies') && size >= 50_000) {
        const checkPage = (result:typeof observed, limit:number, label:string) => {
          const blocks = result.roots.filter(root => planNodes(root).some(node => node['Relation Name'] === 'issue_links'))
            .reduce((sum,root) => sum + sharedBlocks(root),0);
          t.diagnostic(label + ': ' + blocks + ' dependency buffer accesses, ' + result.queries + ' queries');
          if (blocks > 48 * limit) problems.push(label + ': ' + blocks + ' dependency buffer accesses');
          if (!result.nodes.some(node => node['Index Name'] === 'plans_block_links_by_project'))
            problems.push(label + ': dependencies did not use their project index');
        };
        checkPage(observed,50,label);
        assert.ok(observed.body.nextCursor,label);
        const second = await plans(path + endpoint + '&cursor=' + observed.body.nextCursor,label + ' next',maxQueries);
        checkPage(second,50,label + ' next');
        const double = await plans(path + '/dependencies?limit=100',label + ' limit=100',maxQueries);
        checkPage(double,100,label + ' limit=100');
        assert.deepEqual([...observed.body.items!,...second.body.items!],double.body.items);
        assert.ok(second.queries <= observed.queries + 1 && double.queries <= observed.queries + 1,label);
      }
    }
  }
  const capacity = await plans<PlanCapacity>(noIterations + '/capacity','100000 capacity without iterations',20);
  assert.deepEqual(capacity.body,{iterations:[],truncated:true});
  const capacityBlocks = capacity.roots.reduce((sum,node) => sum + sharedBlocks(node),0);
  t.diagnostic('100000 capacity without iterations: ' + capacityBlocks + ' buffers');
  if (capacityBlocks > 18_000) problems.push('capacity without iterations: ' + capacityBlocks + ' buffers');
  const sparse = async (path:string, label:string, expected:number) => {
    const observed = await plans(path + '/dependencies?limit=50',label,23);
    const blocks = observed.roots.reduce((sum,root) => sum + sharedBlocks(root),0);
    const links = observed.nodes.filter(({ 'Relation Name':relation }) => relation === 'issue_links');
    const linkBlocks = links.reduce((sum,node) => sum+sharedBlocks(node),0);
    const indexes = [...new Set(observed.nodes.filter(node => node['Actual Loops'] > 0).flatMap(relationIndexes))];
    t.diagnostic(label + ': ' + blocks + ' buffers, ' + linkBlocks + ' link buffers, ' + indexes.join(', '));
    assert.equal(observed.body.items?.length,expected,label);
    if (blocks > 55_000 || linkBlocks > 5_000) problems.push(label + ': ' + blocks + ' buffers, ' + linkBlocks + ' link buffers');
    report(label + ' sequential scan',observed.nodes.filter(node =>
      node['Actual Loops'] > 0 && node['Node Type'] === 'Seq Scan' && relations.has(node['Relation Name'] ?? '')));
    return observed;
  };
  await sparse(excluded,'100000 excluded statuses dependencies',0);
  await sparse(excludedBoard,'59000 board excluded statuses dependencies',0);
  const {rows:rules} = await f.db.pool.query<{scheme_id:string;principals:string[]}>(
    "SELECT scheme_id,principals FROM permission_rules WHERE action='issue.view'");
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['assignee','role:admin'] WHERE action='issue.view'");
  const mainProjects = [project.get('HARBOR'),project.get('CARGO')];
  const {rows:assigned} = await f.db.pool.query<{id:string}>(
    'UPDATE issues SET assignee_id=$1 WHERE project_id=ANY($2::uuid[]) AND number BETWEEN 100 AND 130 RETURNING id',
    [f.member.id,mainProjects]);
  const {rows:[linked]} = await f.db.pool.query<{count:number}>(
    "SELECT count(*)::int FROM issue_links WHERE kind='blocks' AND source_id=ANY($1::uuid[]) AND target_id=ANY($1::uuid[])",
    [assigned.map(({id}) => id)]);
  await analyzePerfTables(f.db.pool,statistics,plansInstanceTables);
  await sparse(noIterations,'100000 assignee-only dependencies',Math.min(50,linked!.count));
  const summary = await plans<PlanWorkSummary>(noIterations + '/summary','100000 assignee-only summary',20);
  assert.equal(summary.body.total,assigned.length);
  const summaryBlocks = summary.roots.reduce((sum,node) => sum + sharedBlocks(node),0);
  t.diagnostic('100000 assignee-only summary: ' + summaryBlocks + ' buffers');
  report('assignee-only summary',summary.nodes.filter(node =>
    node['Actual Loops'] > 0 && node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'issues'));
  if (summaryBlocks > 45_000) problems.push('assignee-only summary: ' + summaryBlocks + ' buffers');
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['author','role:admin'] WHERE action='issue.view'");
  await f.db.pool.query('UPDATE issues SET author_id=$1 WHERE id=ANY($2::uuid[])',[f.member.id,assigned.map(({id}) => id)]);
  await analyzePerfTables(f.db.pool,statistics,plansInstanceTables);
  const author = await sparse(noIterations,'100000 author-only dependencies',Math.min(50,linked!.count));
  if (!author.nodes.some(node => node['Index Name'] === 'plans_issues_by_reporter' && node['Actual Loops'] > 0))
    problems.push('author-only dependencies did not use their reporter index');
  // Keep exactly every twentieth issue visible. The dataset links numbers
  // one or two apart, so a project-wide graph walk would return nothing.
  let sparseEndpoints = 0;
  for (let first=1; first<=50_000; first+=5000) {
    const {rowCount} = await f.db.pool.query(
      `UPDATE issues SET assignee_id=$1,author_id=$1
       WHERE project_id=ANY($2::uuid[]) AND number BETWEEN $3 AND $4 AND number%20=0`,
      [f.member.id,mainProjects,first,first+4999]);
    sparseEndpoints += rowCount ?? 0;
  }
  await f.db.pool.query(
    'UPDATE issues SET assignee_id=NULL,author_id=$1 WHERE id=ANY($2::uuid[]) AND number%20<>0',
    [f.admin.id,assigned.map(({id}) => id)]);
  assert.equal(sparseEndpoints,5000);
  const singleStatus = await create('Ожидающие на причале',projects('HARBOR','CARGO'),{
    statusIds:(await f.db.pool.query<{id:string}>(
      'SELECT id FROM issue_statuses WHERE project_id=ANY($1::uuid[]) AND position<>1',[mainProjects])).rows.map(({id}) => id),
  },false);
  const emptyGraph = async (path:string, label:string, budget:number, maxLinks:number) => {
    const observed = await plans(path + '/dependencies?limit=50',label,23);
    assert.deepEqual(observed.body,{items:[],nextCursor:null},label);
    const blocks = observed.roots.reduce((sum,node) => sum + sharedBlocks(node),0);
    const links: (PlanNode & {'Rows Removed by Filter'?:number})[] = observed.nodes.filter(node =>
      node['Relation Name'] === 'issue_links' && node['Actual Loops'] > 0);
    const visited = links.reduce((sum,node) => sum +
      node['Actual Loops'] * (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)),0);
    t.diagnostic(label + ': ' + blocks + ' buffers, ' + visited + ' link rows, ' + observed.queries + ' queries');
    if (blocks > budget || visited > maxLinks)
      problems.push(label + ': ' + blocks + ' buffers, ' + visited + ' link rows');
    report(label + ' sequential scan',observed.nodes.filter(node =>
      node['Actual Loops'] > 0 && node['Node Type'] === 'Seq Scan' && relations.has(node['Relation Name'] ?? '')));
    const indexes = new Set(links.flatMap(relationIndexes));
    if (!indexes.has('issue_links_kind_source') && !indexes.has('issue_links_source_id_target_id_kind_key'))
      problems.push(label + ': no dependency endpoint index');
  };
  for (const principal of ['assignee','author']) {
    await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY[$1,'role:admin'] WHERE action='issue.view'",[principal]);
    await analyzePerfTables(f.db.pool,statistics,plansInstanceTables);
    await emptyGraph(noIterations,'5000 ' + principal + '-only endpoints',80_000,10_000);
  }
  for (const {scheme_id,principals} of rules) await f.db.pool.query(
    "UPDATE permission_rules SET principals=$2 WHERE scheme_id=$1 AND action='issue.view'",[scheme_id,principals]);
  await analyzePerfTables(f.db.pool,statistics,plansInstanceTables);
  await emptyGraph(singleStatus,'100000 single included status',310_000,70_000);
  const {rows:lateLinks} = await f.db.pool.query<{id:string}>(
    `INSERT INTO issue_links(id,source_id,target_id,kind)
     SELECT edge.id,source.id,target.id,'blocks'
     FROM (VALUES ('ffffffff-ffff-4fff-8fff-fffffffffff0'::uuid,20,40),
                  ('ffffffff-ffff-4fff-8fff-fffffffffff1'::uuid,40,80)) edge(id,from_number,to_number)
     JOIN issues source ON source.project_id=$1 AND source.number=edge.from_number
     JOIN issues target ON target.project_id=$2 AND target.number=edge.to_number RETURNING id`,mainProjects);
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['assignee','role:admin'] WHERE action='issue.view'");
  const latePath = noIterations + '/dependencies?limit=1';
  const firstLate = (await plans(latePath,'5000 endpoints with late cross-project links',23)).body;
  assert.ok(firstLate.nextCursor);
  const nextLate = (await plans(latePath + '&cursor=' + firstLate.nextCursor,'5000 endpoints with a cursor',23)).body;
  assert.equal(nextLate.nextCursor,null);
  assert.deepEqual([...firstLate.items!,...nextLate.items!].map(({id}) => id),lateLinks.map(({id}) => id).sort());
  for (const {scheme_id,principals} of rules) await f.db.pool.query(
    "UPDATE permission_rules SET principals=$2 WHERE scheme_id=$1 AND action='issue.view'",[scheme_id,principals]);
  // The dense case above keeps all unrelated links. Exercise the streaming
  // branch separately, after verifying the indexed paths with links present.
  await f.db.pool.query('DELETE FROM issue_links');
  await analyzePerfTables(f.db.pool,statistics,plansInstanceTables);
  for (const size of [50_000,100_000]) {
    const nodes = (await plans(direct.find(plan => plan.size === size)!.path + '/summary',size + ' link-free summary',20))
      .nodes.filter(node => node['Actual Loops'] > 0);
    report(size + ' link-free summary',nodes.filter(node => node['Node Type'] === 'Seq Scan' && relations.has(node['Relation Name'] ?? '')));
    report(size + ' link-free non-project issue range',nodes.filter(unboundedIssueRange));
    assert.ok(nodes.some(node => node['Index Name'] === 'issues_by_board_sprint'), 'link-free summary should read sprints by project');
    report(size + ' link-free sprint probe',nodes.filter(node => node['Index Name'] === 'issues_sprint_members'));
  }
  if (forcedScans.size) problems.push('enable_seqscan was disabled for ' + [...forcedScans].join(', '));
  for (const problem of problems) t.diagnostic(problem);
  assert.deepEqual(problems,[]);
});

test('dependency plans keep visibility bounded across 5, 20 and 50 projects', async t => {
  const f = await issueFixture(t);
  const projects:string[] = [];
  const issues:Issue[] = [];
  for (let n=0; n<50; n++) {
    const project = await f.project('DOCK' + (n+10));
    await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[project.id,f.viewer.id]);
    projects.push(project.id);
    const current = await response<Issue>(await f.request(f.admin,'/projects/' + project.id + '/issues','POST',{
      title:'Накладная для причала ' + (n+1),
    }),201);
    const previous = issues.at(-1);
    if (previous) await response(await f.request(f.admin,'/issues/' + previous.key + '/links','POST',{
      type:'blocks',targetKey:current.key,
    }),201);
    issues.push(current);
  }
  const paths = new Map<number,string>();
  for (const count of [5,20,50]) {
    const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
      name:'Погрузка на ' + count + ' причалах',access:'authenticated',
      sources:projects.slice(0,count).map(id => ({kind:'project',id})),
    }),201);
    paths.set(count,'/plans/' + plan.id);
  }
  const ids = issues.map(({id}) => id);
  const check = async (label:string) => {
    for (const [count,path] of paths) {
      let result:Response|undefined;
      const queries = await captureQueries('taskcup-tql',async () => {
        result = await f.request(f.viewer,path + '/dependencies?limit=50');
      });
      const roots:PlanNode[] = [];
      let linkBlocks = 0;
      let linkNodes = 0;
      for (const query of queries.filter(query => /\bissues\b|\bissue_links\b/.test(query.sql))) {
        const root = await analyzedPlan(f.db.pool,query,true);
        roots.push(root);
        if (/\bissue_links\b/.test(query.sql)) {
          linkBlocks += sharedBlocks(root);
          linkNodes += planNodes(root).length;
        }
      }
      const blocks = roots.reduce((sum,root) => sum+sharedBlocks(root),0);
      const activeNodes = roots.flatMap(planNodes).filter(node => node['Actual Loops'] > 0).length;
      t.diagnostic(label + ' ' + count + ': HTTP ' + result?.status + ', ' + blocks + ' buffers (' + linkBlocks +
        ' for the dependency page), ' + linkNodes + ' dependency plan nodes, ' + queries.length + ' queries');
      if (result?.status !== 200 || blocks > 15_000 || linkBlocks > 5_000 || linkNodes > 100 || activeNodes > 400 || queries.length > 23)
        problems.push(label + ' ' + count + ': ' + result?.status + ', ' + blocks + ' buffers, ' + linkNodes + ' dependency plan nodes');
      if (result?.status !== 200) continue;
      const page = await response<{items:PlanDependency[];nextCursor:string|null}>(result,200);
      assert.equal(page.nextCursor,null);
      assert.deepEqual(page.items.map(({fromKey,toKey}) => fromKey + '>' + toKey).sort(),
        issues.slice(1,count).map(({key},index) => issues[index]!.key + '>' + key).sort());
    }
  };
  const problems:string[] = [];
  assert.equal((await response<PlanWorkSummary>(await f.request(f.viewer,paths.get(5) + '/summary'),200)).total,5);
  await check('viewer');
  await f.db.pool.query('UPDATE issues SET author_id=$1,assignee_id=$1 WHERE id=ANY($2::uuid[])',[f.viewer.id,ids]);
  const {rows:[scheme]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_schemes(name) VALUES ('Причал с доступом исполнителю') RETURNING id");
  await f.db.pool.query(
    `INSERT INTO permission_rules(scheme_id,action,principals)
     SELECT $1,r.action,CASE WHEN r.action='issue.view' THEN ARRAY['assignee','role:admin'] ELSE r.principals END
     FROM permission_rules r JOIN projects p ON p.permission_scheme_id=r.scheme_id WHERE p.id=$2`,[scheme!.id,projects[0]]);
  await f.db.pool.query('UPDATE projects SET permission_scheme_id=$1 WHERE id=$2',[scheme!.id,projects[0]]);
  await check('mixed');
  for (const principal of ['author','assignee']) {
    await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY[$1,'role:admin'] WHERE action='issue.view'",[principal]);
    await check(principal);
  }
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['author','assignee','role:admin'] WHERE action='issue.view'");
  await check('author and assignee');
  assert.deepEqual(problems,[]);
});
