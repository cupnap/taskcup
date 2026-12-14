import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {test} from 'node:test';
import type {Page, Plan, PlanDependency, PlanWorkItem, PlanWorkSummary} from '@taskcup/shared';
import type {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues','issue_links','release_issue_versions','plan_drafts','project_members'];
const projects = [
  {key:'DISTR', name:'Распределение грузов'},
  {key:'TERMIN', name:'Эксплуатация терминалов'},
  {key:'FLEETS', name:'Парк рефрижераторов'},
  {key:'PICKUP', name:'Сбор грузов в регионах'},
  {key:'STOW', name:'Приёмка на складах'},
];
const keys = projects.map(({key}) => key);
const issueCount = 200_000;
const perProject = issueCount / projects.length;
const highestLevel = 8;
const rootNumber = 51;
const epicNumber = rootNumber + highestLevel - 1;
const firstStory = 101;
const storyCount = 4_000;
const subtasks = 250;

async function seedHierarchy(pool:Pool, projectIds:string[]) {
  await pool.query(
    `INSERT INTO issue_hierarchy_levels(level,name)
     SELECT level,'Уровень программы '||level FROM generate_series(2,$1::int) level`,[highestLevel],
  );
  await pool.query(
    `WITH types AS (
       INSERT INTO issue_type_catalogue(name,position,level,hierarchy_override)
       SELECT name,100+level,'standard',level FROM issue_hierarchy_levels WHERE level BETWEEN 2 AND $2
       RETURNING id,name,position
     )
     INSERT INTO issue_types(project_id,name,position,catalogue_id)
     SELECT p.project_id,t.name,t.position,t.id FROM types t CROSS JOIN unnest($1::uuid[]) p(project_id)`,
    [projectIds,highestLevel],
  );
  await pool.query(
    `UPDATE issues i SET type_id=t.id,title=t.name||' · подготовка к запуску',
       parent_id=parent.id,start_date=NULL,due_date=NULL
     FROM issue_types t LEFT JOIN issues parent ON parent.project_id=t.project_id
       AND parent.number=$2::int-t.hierarchy_level AND t.hierarchy_level<$3
     WHERE i.project_id=t.project_id AND i.project_id=ANY($1::uuid[])
       AND i.number=$2::int-t.hierarchy_level+1 AND t.hierarchy_level BETWEEN 1 AND $3`,
    [projectIds,epicNumber,highestLevel],
  );
  await pool.query(
    `UPDATE issues i SET parent_id=parent.id,due_date=NULL,
       target_start=CASE WHEN i.number >= $3::int+$5::int THEN date '2029-05-07'+i.number%21 END,
       target_end=CASE WHEN i.number >= $3::int+$5::int THEN date '2029-05-12'+i.number%21 END,
       story_points=(i.number%7)*0.5,worklog_original=(i.number%9)*3600
     FROM issues parent
     WHERE i.project_id=ANY($1::uuid[]) AND i.number BETWEEN $3 AND ($3::int+$4::int-1)
       AND parent.project_id=i.project_id AND parent.number=$2`,[projectIds,epicNumber,firstStory,storyCount,subtasks],
  );
  await pool.query(
    `UPDATE issues i SET type_id=t.id,parent_id=parent.id,target_start=date '2029-05-08'+i.number%21,
       target_end=date '2029-05-13'+i.number%21
     FROM issue_types t JOIN issues parent ON parent.project_id=t.project_id
       WHERE i.project_id=t.project_id AND i.project_id=ANY($1::uuid[]) AND t.subtask
         AND i.number BETWEEN $2 AND ($2::int+$3::int-1) AND parent.number=i.number-$4`,
    [projectIds,firstStory+storyCount,subtasks,storyCount],
  );
}

const dataset: TestDataset = {
  name:'planscrossproject',
  sources:[__filename,resolve(__dirname,'../src/seed-perf.ts'),resolve(__dirname,'perf-stats.ts')],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,tables);
    const ids: string[] = [];
    for (const {key,name} of projects) {
      await seedPerfIssues(pool,key,perProject / 2,{analyze:false});
      const project = await seedPerfIssues(pool,key,perProject,{analyze:false});
      await pool.query('UPDATE projects SET name=$2 WHERE id=$1',[project.id,name]);
      ids.push(project.id);
    }
    await seedHierarchy(pool,ids);
    await pool.query(
      `INSERT INTO issue_links(source_id,target_id,kind)
       SELECT source.id,target.id,'blocks'
       FROM unnest($1::uuid[],$2::uuid[]) pair(source_project,target_project)
       JOIN issues source ON source.project_id=pair.source_project
       JOIN issues target ON target.project_id=pair.target_project AND target.number=source.number
       WHERE source.number=$3 OR source.number BETWEEN $4 AND ($4::int+79)`,
      [ids.slice(0,-1),ids.slice(1),rootNumber,firstStory],
    );
  },
};

function percentile95(durations: number[]) {
  return durations.sort((a,b) => a - b)[Math.ceil(durations.length * 0.95) - 1]!;
}

for (const mode of perfStatsModes()) test('Plans across five projects, 200,000 issues and ten hierarchy levels, ' + mode, async t => {
  for (let iteration = 1; iteration <= 3; iteration++) await t.test('run ' + iteration, async t => {
    const f = await issueFixture(t,undefined,dataset);
    await f.db.pool.query("INSERT INTO project_members SELECT id,$1,'admin' FROM projects WHERE key=ANY($2::text[])",[f.admin.id,keys]);
    const {rows:projects} = await f.db.pool.query<{id:string;key:string}>('SELECT id,key FROM projects WHERE key=ANY($1::text[]) ORDER BY key',[keys]);
    const ids = projects.map(({id}) => id);
    const {rows:[shape]} = await f.db.pool.query<{issueCount:number;minDepth:number;maxDepth:number;projectCount:number}>(
      `WITH RECURSIVE chain AS (
         SELECT id,project_id,parent_id,1 AS depth FROM issues WHERE project_id=ANY($1::uuid[]) AND number=$2
         UNION ALL
         SELECT i.id,chain.project_id,i.parent_id,chain.depth+1 FROM chain JOIN issues i ON i.id=chain.parent_id
       )
       SELECT (SELECT count(*)::int FROM issues WHERE project_id=ANY($1::uuid[])) AS "issueCount",
         min(depth) AS "minDepth",max(depth) AS "maxDepth",count(*)::int AS "projectCount"
       FROM chain WHERE parent_id IS NULL`,[ids,firstStory+storyCount],
    );
    assert.deepEqual(shape,{issueCount,minDepth:10,maxDepth:10,projectCount:5});
    const direct = await response<Plan>(await f.request(f.admin,'/plans','POST',{
      name:'Распределение грузов по терминалам',sources:ids.map(id => ({kind:'project',id})),
    }),201);
    const filter = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
      name:'Эксплуатация терминала',q:'project = TERMIN AND labels = склад',
    }),201);
    const mixed = await response<Plan>(await f.request(f.admin,'/plans','POST',{
      name:'Перевозки и складские операции',sources:[
        ...projects.filter(({key}) => key !== 'TERMIN').map(({id}) => ({kind:'project',id})),
        {kind:'filter',id:filter.id},
      ],
    }),201);
    await analyzePerfTables(f.db.pool,mode,tables);

    const directUrl = '/plans/' + direct.id;
    const items = (url: string) => f.request(f.admin,url).then(res => response<Page<PlanWorkItem>>(res,200));
    const {nextCursor} = await items(directUrl + '/items?limit=50');
    assert.ok(nextCursor);
    const query = directUrl + '/items?limit=50&cursor=' + nextCursor;
    const times = {page:[] as number[],mixed:[] as number[],dependencies:[] as number[],summary:[] as number[]};
    const sample = async <T>(run: () => Promise<T>, timing: keyof typeof times, index: number) => {
      const start = performance.now();
      const result = await run();
      if (index >= 5) times[timing].push(performance.now() - start);
      return result;
    };
    for (let index = 0; index < 25; index++) {
      const page = await sample(() => items(query),'page',index);
      assert.equal(page.items.length,50);
      const root = page.items.find(({level}) => level === highestLevel);
      assert.deepEqual([root?.start,root?.end],['2029-05-07','2029-06-02']);
      const grouped = await sample(() => items('/plans/' + mixed.id + '/items?limit=50&groupBy=labels&colorBy=project'),'mixed',index);
      assert.equal(grouped.items.length,50);
      assert.ok(grouped.items.every(({groupValues}) => groupValues?.project?.length === 1 && groupValues.labels?.length));
      const links = await sample(async () => response<Page<PlanDependency>>(
        await f.request(f.admin,directUrl + '/dependencies?limit=50'),200),'dependencies',index);
      assert.equal(links.items.length,50);
      const summary = await sample(async () => response<PlanWorkSummary>(
        await f.request(f.admin,directUrl + '/summary'),200),'summary',index);
      assert.equal(summary.total,issueCount);
    }
    const budgets = Object.entries(times).map(([name,measured]) => ({name,p95:percentile95(measured)}));
    t.diagnostic(budgets.map(({name,p95}) => name + ' p95 ' + p95.toFixed(1) + ' ms').join(', '));
    for (const {name,p95} of budgets) assert.ok(p95 < 250,name + ' p95 must stay below 250 ms, measured ' + p95.toFixed(1));
  });
});
