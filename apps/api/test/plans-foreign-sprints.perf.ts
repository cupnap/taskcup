import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Plan, PlanWorkSummary} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, perfStatsModes} from './perf-stats';
import {insideProjects, outsideProjects, plansInstance, plansInstanceTables} from './plans-instance-dataset';

// Plans of different sizes in an instance where most sprints and links belong
// to other projects: a large plan (above the indexed threshold) and a small one,
// some of their issues in sprints of foreign projects, dense, sparse and no links.
const p95 = (values: number[]) => values.sort((a,b) => a-b)[Math.ceil(values.length*0.95)-1]!;
const stable = ({total,done,scheduled,overdue,sprintDateConflicts,parentDateConflicts}:PlanWorkSummary) =>
  ({total,done,scheduled,overdue,sprintDateConflicts,parentDateConflicts});
const phases = [
  ['dense links',''],
  ['sparse links','DELETE FROM issue_links WHERE id NOT IN (SELECT id FROM issue_links ORDER BY source_id LIMIT 3000)'],
  ['no links','DELETE FROM issue_links'],
] as const;

for (const mode of perfStatsModes()) test('Plans of 16,000 and 3,000 issues with foreign sprints and dense, sparse or no links, ' + mode, async t => {
  for (let run = 1; run <= 3; run++) await t.test('run ' + run, async t => {
    const f = await issueFixture(t,undefined,plansInstance);
    const keys = [...outsideProjects,...insideProjects].map(([key]) => key);
    await f.db.pool.query(
      `INSERT INTO project_members(project_id,user_id,role)
       SELECT id,$1::uuid,'admin' FROM projects WHERE key=ANY($3::text[])
       UNION ALL SELECT id,$2::uuid,'member' FROM projects WHERE key=ANY($3::text[])`,
      [f.admin.id,f.member.id,keys]);
    const {rows} = await f.db.pool.query<{id:string;key:string}>('SELECT id,key FROM projects WHERE key=ANY($1::text[])',[keys]);
    const project = new Map(rows.map(({id,key}) => [key,id]));
    const create = async (name:string, sources:string[]) => response<Plan>(await f.request(f.admin,'/plans','POST',{
      name,sources:sources.map(key => ({kind:'project',id:project.get(key)})),shares:[{kind:'user',id:f.member.id,role:'editor'}],
    }),201);
    const plans = {large:await create('Большой план',['PLANA','PLANB']),small:await create('Малый план',['SMALLC'])};
    await analyzePerfTables(f.db.pool,mode,plansInstanceTables);
    for (const plan of Object.values(plans)) {
      const team = {id:randomUUID(),name:'Сменная бригада',teamId:null,boardId:null,unit:'points',capacity:100,members:8,iterationDays:14};
      const iteration = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Терминал',start:'2029-01-01',end:'2029-12-31',capacity:null};
      await response(await f.request(f.admin,'/plans/' + plan.id + '/planning','PUT',{
        version:1,teams:[team],iterations:[iteration],allocations:[],releases:[],
      }),200);
    }
    const times: Record<string,number[]> = {};
    const sample = async (name:string, url:string, index:number) => {
      const start = performance.now();
      const res = await f.request(f.member,url);
      const ms = performance.now() - start;
      if (res.status !== 200) throw Error(name + ' ' + res.status + ' ' + await res.text());
      await res.arrayBuffer();
      if (index >= 3) (times[name] ??= []).push(ms);
    };
    const baseline = new Map<string,ReturnType<typeof stable>>();
    for (const [phase,cleanup] of phases) {
      if (cleanup) {
        await f.db.pool.query(cleanup);
        await analyzePerfTables(f.db.pool,mode,plansInstanceTables);
      }
      for (const [size,plan] of Object.entries(plans)) {
        const summary = stable(await response<PlanWorkSummary>(await f.request(f.member,'/plans/' + plan.id + '/summary'),200));
        t.diagnostic(phase + ' ' + size + ' ' + JSON.stringify(summary));
        assert.equal(summary.total,size === 'large' ? 16_000 - 160 : 3_000 - 30);
        assert.ok(summary.scheduled > 0 && summary.sprintDateConflicts > 0);
        if (baseline.has(size)) assert.deepEqual(summary,baseline.get(size),phase + ': links changed the ' + size + ' plan summary');
        else baseline.set(size,summary);
      }
      for (let index = 0; index < 13; index++) for (const [size,plan] of Object.entries(plans)) {
        const base = '/plans/' + plan.id;
        await sample(phase + ' ' + size + ' summary',base + '/summary',index);
        await sample(phase + ' ' + size + ' capacity',base + '/capacity',index);
        await sample(phase + ' ' + size + ' dependencies',base + '/dependencies?limit=50',index);
        await sample(phase + ' ' + size + ' page',base + '/items?limit=50',index);
      }
    }
    const measurements = Object.entries(times).map(([name,values]) => [name,p95(values)] as const);
    t.diagnostic(mode + ' run ' + run + ': ' + measurements.map(([name,ms]) => name + ' p95 ' + ms.toFixed(1) + ' ms').join(', '));
    const exceeded = measurements.filter(([name,ms]) => /summary|dependencies|capacity/.test(name) ? ms > 250 : ms >= 300);
    assert.deepEqual(exceeded,[],'endpoint p95 exceeded its budget');
  });
});
