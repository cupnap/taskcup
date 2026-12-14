import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {test} from 'node:test';
import type {Page, Plan, PlanCapacity, PlanDependency, PlanWorkItem, PlanWorkSummary} from '@taskcup/shared';
import type {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues','issue_links','release_issue_versions','plan_drafts','project_members','board_sprints','release_versions'];
const big = ['HARBOR','CARGO','RAILS','DEPOT'];

async function extras(pool: Pool, ids: string[]) {
  await pool.query(
    `INSERT INTO release_versions(project_id,name,position,start_date,release_date)
     SELECT p,'Выпуск '||n,n,date '2029-01-01'+n*14,date '2029-01-14'+n*14 FROM unnest($1::uuid[]) p CROSS JOIN generate_series(1,10) n`,[ids]);
  await pool.query(`INSERT INTO boards(project_id,name,kind) SELECT p,'Спринты','scrum' FROM unnest($1::uuid[]) p`,[ids]);
  await pool.query(
    `INSERT INTO board_sprints(project_id,board_id,name,status,start_date,end_date)
     SELECT b.project_id,b.id,'Спринт '||n,'planned',date '2029-01-01'+n*14,date '2029-01-13'+n*14
     FROM boards b CROSS JOIN generate_series(1,20) n WHERE b.project_id=ANY($1::uuid[]) AND b.name='Спринты'`,[ids]);
  const client = await pool.connect();
  try {
    await client.query('SET enable_seqscan=off');
    for (const id of ids) {
      for (let from = 1; from <= 50_000; from += 5000) {
        const values = [id,from,from+4999];
        await client.query(`INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
          SELECT i.project_id,i.id,'fixVersions',v.id FROM issues i JOIN release_versions v
            ON v.project_id=i.project_id AND v.position=1+i.number%10
          WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3`,values);
        await client.query(`UPDATE issues i SET board_sprint_id=s.id FROM board_sprints s
          WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3 AND s.project_id=i.project_id
            AND s.name='Спринт '||(1+i.number%20)`,values);
        await client.query(`INSERT INTO issue_links(source_id,target_id,kind)
          SELECT a.id,b.id,'blocks' FROM issues a JOIN issues b ON b.project_id=a.project_id AND b.number=a.number+1
          WHERE a.project_id=$1 AND a.number BETWEEN $2 AND $3`,values);
      }
    }
  } finally {
    await client.query('RESET enable_seqscan');
    client.release();
  }
}

const dataset: TestDataset = {
  name:'planssmall',
  sources:[__filename,resolve(__dirname,'../src/seed-perf.ts'),resolve(__dirname,'perf-stats.ts')],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,tables);
    const ids: string[] = [];
    for (const key of big) ids.push((await seedPerfIssues(pool,key,50_000,{analyze:false})).id);
    const small = await seedPerfIssues(pool,'SMALL',300,{analyze:false});
    await extras(pool,[...ids,small.id]);
    await pool.query(
      `UPDATE issues SET target_end=date '2029-12-31' WHERE project_id=$1 AND number BETWEEN 1 AND 4`,[small.id]);
    await pool.query(
      `INSERT INTO issue_links(source_id,target_id,kind)
       SELECT a.id,b.id,'blocks' FROM issues a JOIN issues b ON b.number=a.number
       WHERE a.number=1 AND ((a.project_id=$1 AND b.project_id=$2) OR (a.project_id=$2 AND b.project_id=$1))`,
      [small.id,ids[0]]);
  },
};

const p95 = (values: number[]) => values.sort((a,b) => a-b)[Math.ceil(values.length*0.95)-1]!;

for (const mode of perfStatsModes()) test('Plans with 300 issues inside an instance of 200,000 issues and dependencies, ' + mode, async t => {
  for (let run = 1; run <= 3; run++) await t.test('run ' + run, async t => {
    const f = await issueFixture(t,undefined,dataset);
    await f.db.pool.query(
      `INSERT INTO project_members(project_id,user_id,role)
       SELECT id,$1::uuid,'admin' FROM projects WHERE key=ANY($3::text[])
       UNION ALL SELECT id,$2::uuid,'member' FROM projects WHERE key=ANY($3::text[])`,
      [f.admin.id,f.member.id,[...big,'SMALL']]);
    const {rows:[small]} = await f.db.pool.query<{id:string}>("SELECT id FROM projects WHERE key='SMALL'");
    const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
      name:'Малый план',sources:[{kind:'project',id:small!.id}],shares:[{kind:'user',id:f.member.id,role:'editor'}],
    }),201);
    await analyzePerfTables(f.db.pool,mode,tables);
    const base = '/plans/' + plan.id;
    const team = {id:randomUUID(),name:'Сменная бригада',teamId:null,boardId:null,unit:'points',capacity:100,members:8,iterationDays:14};
    const iteration = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Терминал',start:'2029-01-01',end:'2029-12-31',capacity:null};
    await response(await f.request(f.admin,base + '/planning','PUT',{
      version:1,teams:[team],iterations:[iteration],allocations:[],releases:[],
    }),200);
    const summary = await response<PlanWorkSummary>(await f.request(f.member,base + '/summary'),200);
    assert.equal(summary.total,300);
    assert.ok(summary.dependencyConflicts >= 4);
    const links = await response<Page<PlanDependency>>(await f.request(f.member,base + '/dependencies?limit=50'),200);
    assert.equal(links.items.length,50);
    assert.ok(links.items.every(({fromKey,toKey}) => fromKey.startsWith('SMALL-') && toKey.startsWith('SMALL-')));
    assert.ok(links.nextCursor);
    const next = await response<Page<PlanDependency>>(
      await f.request(f.member,base + '/dependencies?limit=50&cursor=' + links.nextCursor),200);
    assert.equal(next.items.length,50);
    assert.equal(new Set([...links.items,...next.items].map(({id}) => id)).size,100);
    const capacity = await response<PlanCapacity>(await f.request(f.member,base + '/capacity'),200);
    assert.ok(capacity.iterations[0]?.unestimated);
    const times: Record<string,number[]> = {};
    const sample = async (name:string, url:string, index:number) => {
      const start = performance.now();
      const res = await f.request(f.member,url);
      const ms = performance.now() - start;
      if (res.status !== 200) throw Error(name + ' ' + res.status + ' ' + await res.text());
      await res.arrayBuffer();
      if (index >= 3) (times[name] ??= []).push(ms);
    };
    const first = await response<Page<PlanWorkItem>>(await f.request(f.admin,base + '/items?limit=50'),200);
    await response(await f.request(f.admin,base + '/scenarios/' + plan.defaultScenarioId + '/drafts','POST',{version:1,edits:first.items.map((item,n) => ({
      issueId:item.id,revision:item.revision,patch:{storyPoints:n%8},
    }))}),201);
    for (let index = 0; index < 13; index++) {
      await sample('summary',base + '/summary',index);
      await sample('page',base + '/items?limit=50',index);
      await sample('dependencies',base + '/dependencies?limit=50',index);
      await sample('review',base + '/scenarios/' + plan.defaultScenarioId + '/drafts?limit=50',index);
      await sample('capacity',base + '/capacity',index);
    }
    const measurements = Object.entries(times).map(([name,values]) => [name,p95(values)] as const);
    t.diagnostic(measurements.map(([name,ms]) => name + ' p95 ' + ms.toFixed(1) + ' ms').join(', '));
    const exceeded = measurements.filter(([name,ms]) =>
      ['summary','dependencies','capacity'].includes(name) ? ms > 250 : ms >= 300);
    assert.deepEqual(exceeded,[],'endpoint p95 exceeded its budget');
  });
});
