import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {test} from 'node:test';
import type {Page, Plan, PlanCapacity, PlanWorkItem} from '@taskcup/shared';
import type {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues','issue_links','release_issue_versions','plan_drafts','project_members','board_sprints','release_versions','permission_levels'];
const keys = ['DISTR','TERMIN','FLEETS','PICKUP','STOW'];
const issueCount = 200_000;
const perProject = issueCount / keys.length;

async function extras(pool: Pool, ids: string[]) {
  await pool.query(
    `INSERT INTO release_versions(project_id,name,position,start_date,release_date)
     SELECT p,'Выпуск '||n,n,date '2029-01-01'+n*14,date '2029-01-14'+n*14 FROM unnest($1::uuid[]) p CROSS JOIN generate_series(1,10) n`,[ids]);
  await pool.query(
    `INSERT INTO boards(project_id,name,kind) SELECT p,'Спринты','scrum' FROM unnest($1::uuid[]) p`,[ids]);
  await pool.query(
    `INSERT INTO board_sprints(project_id,board_id,name,status,start_date,end_date)
     SELECT b.project_id,b.id,'Спринт '||n,'planned',date '2029-01-01'+n*14,date '2029-01-13'+n*14
     FROM boards b CROSS JOIN generate_series(1,20) n WHERE b.project_id=ANY($1::uuid[]) AND b.name='Спринты'`,[ids]);
  const client = await pool.connect();
  try {
    // Keep bulk-load statistics stale while giving the fixture's foreign
    // key checks indexed access to the rows they reference.
    await client.query('SET enable_seqscan=off');
    for (const id of ids) {
      for (let from = 1; from <= perProject; from += 5000) {
        const values = [id,from,from+4999];
        await client.query(`INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
          SELECT i.project_id,i.id,'fixVersions',v.id FROM issues i JOIN release_versions v
            ON v.project_id=i.project_id AND v.position=1+i.number%10
          WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3`,values);
        await client.query(`UPDATE issues i SET board_sprint_id=s.id FROM board_sprints s
          WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3 AND s.project_id=i.project_id
            AND s.name='Спринт '||(1+i.number%20)`,values);
      }
    }
  } finally {
    await client.query('RESET enable_seqscan');
    client.release();
  }
  await pool.query(
    `WITH l AS (INSERT INTO permission_levels(project_id,name,principals)
       SELECT p,'Только администраторы',ARRAY['role:admin'] FROM unnest($1::uuid[]) p RETURNING id,project_id)
     UPDATE issues i SET security_level_id=l.id FROM l WHERE i.project_id=l.project_id AND i.number%100=7`,[ids]);
}

const dataset: TestDataset = {
  name:'plansprobereal',
  sources:[__filename,resolve(__dirname,'../src/seed-perf.ts'),resolve(__dirname,'perf-stats.ts')],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,tables);
    const ids: string[] = [];
    for (const key of keys) {
      const project = await seedPerfIssues(pool,key,perProject,{analyze:false});
      ids.push(project.id);
    }
    await extras(pool,ids);
  },
};

const p95 = (values: number[]) => values.sort((a,b) => a-b)[Math.ceil(values.length*0.95)-1]!;

for (const mode of perfStatsModes()) test('Plans with 200,000 sprint and release assignments, ' + mode, async t => {
  for (let run = 1; run <= 3; run++) await t.test('run ' + run, async t => {
    const f = await issueFixture(t,undefined,dataset);
    await f.db.pool.query(
      `INSERT INTO project_members(project_id,user_id,role)
       SELECT id,$1::uuid,'admin' FROM projects WHERE key=ANY($3::text[])
       UNION ALL SELECT id,$2::uuid,'member' FROM projects WHERE key=ANY($3::text[])`,
      [f.admin.id,f.member.id,keys]);
    const {rows:projects} = await f.db.pool.query<{id:string}>('SELECT id FROM projects WHERE key=ANY($1::text[]) ORDER BY key',[keys]);
    const {rows:[shape]} = await f.db.pool.query<{issues:number;sprints:number;releases:number;restricted:number}>(
      `SELECT count(*)::int AS issues,count(board_sprint_id)::int AS sprints,count(security_level_id)::int AS restricted,
        (SELECT count(*)::int FROM release_issue_versions WHERE project_id=ANY($1::uuid[])) AS releases
       FROM issues WHERE project_id=ANY($1::uuid[])`,[projects.map(({id}) => id)]);
    assert.deepEqual(shape,{issues:issueCount,sprints:issueCount,releases:issueCount,restricted:issueCount/100});
    const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
      name:'Реалистичный план',sources:projects.map(({id}) => ({kind:'project',id})),access:'authenticated',
      shares:[{kind:'user',id:f.member.id,role:'editor'}],
    }),201);
    await analyzePerfTables(f.db.pool,mode,tables);
    const base = '/plans/' + plan.id;
    const team = {id:randomUUID(),name:'Сменная бригада',teamId:null,boardId:null,unit:'points',capacity:100,members:8,iterationDays:14};
    const iteration = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Терминал',start:'2029-01-01',end:'2029-12-31',capacity:null};
    await response(await f.request(f.admin,base + '/planning','PUT',{
      version:1,teams:[team],iterations:[iteration],allocations:[],releases:[],
    }),200);
    const times: Record<string,number[]> = {};
    const sample = async (name:string, user:typeof f.admin, url:string, index:number) => {
      const start = performance.now();
      const res = await f.request(user,url);
      const ms = performance.now() - start;
      if (res.status !== 200) throw Error(name + ' ' + res.status + ' ' + await res.text());
      await res.arrayBuffer();
      if (index >= 3) (times[name] ??= []).push(ms);
    };
    for (let index = 0; index < 13; index++) {
      await sample('admin summary',f.admin,base + '/summary',index);
      await sample('admin page',f.admin,base + '/items?limit=50',index);
      await sample('member summary',f.member,base + '/summary',index);
      await sample('member page',f.member,base + '/items?limit=50',index);
      await sample('member dependencies',f.member,base + '/dependencies?limit=50',index);
    }
    const first = await response<Page<PlanWorkItem>>(await f.request(f.admin,base + '/items?limit=50'),200);
    const drafts = base + '/scenarios/' + plan.defaultScenarioId + '/drafts';
    const staged = await f.request(f.admin,drafts,'POST',{version:1,edits:first.items.map((item,n) => ({
      issueId:item.id,revision:item.revision,patch:{storyPoints:n%8,targetDates:{start:'2029-03-02',end:'2029-03-12'}},
    }))});
    await response(staged,201);
    const scenario = await response<{id:string}>(await f.request(f.member,base + '/scenarios','POST',{
      name:'Резервный график',copyFrom:plan.defaultScenarioId,
    }),201);
    for (let index = 0; index < 13; index++) {
      await sample('drafts summary',f.member,base + '/summary',index);
      await sample('drafts page',f.member,base + '/items?limit=50',index);
      await sample('drafts review',f.member,drafts + '?limit=50',index);
      await sample('scenario',f.member,base + '/scenarios/' + scenario.id,index);
      await sample('scenario page',f.member,base + '/items?limit=50&scenarioId=' + scenario.id,index);
      await sample('capacity',f.member,base + '/capacity',index);
    }
    const capacity = await response<PlanCapacity>(await f.request(f.member,base + '/capacity'),200);
    assert.ok(capacity.iterations[0]?.unestimated);
    t.diagnostic(Object.entries(times).map(([name,values]) => name + ' p95 ' + p95(values).toFixed(1) + ' ms').join(', '));
    const exceeded = Object.entries(times).map(([name,values]) => [name,p95(values)] as const).filter(([name,ms]) =>
      name.endsWith('summary') || name.endsWith('dependencies') || name === 'capacity' ? ms > 250 : ms >= 300);
    assert.deepEqual(exceeded,[],'endpoint p95 exceeded its budget');
  });
});
