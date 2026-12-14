import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Page, Plan, PlanWorkItem, PlanWorkSummary} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, perfStatsModes} from './perf-stats';
import {insideProjects, outsideProjects, plansInstance, plansInstanceTables} from './plans-instance-dataset';

// Plans built from saved filters of different shapes: a project list, an OR of
// field conditions across plan and foreign projects, sprint and version
// emptiness, full-text search, and a filter mixed with a project source.
const filters = {
  projects:'project in (PLANA, PLANB) ORDER BY rank',
  mixedFields:'(project = PLANA AND labels = "склад") OR (project = PLANB AND status != "Готово")'
    + ' OR (project = HARBOR AND labels = "эксплуатация" AND due IS NOT EMPTY)',
  planning:'project in (PLANA, SMALLC) AND (sprint IS NOT EMPTY OR fixVersion IS NOT EMPTY) ORDER BY key',
  text:'project = PLANB AND text ~ "накладную"',
} as const;
const p95 = (values: number[]) => values.sort((a,b) => a-b)[Math.ceil(values.length*0.95)-1]!;

for (const mode of perfStatsModes()) test('Plans from heterogeneous saved filters above 4,096 issues, with and without links, ' + mode, async t => {
  for (let run = 1; run <= 3; run++) await t.test('run ' + run, async t => {
    const f = await issueFixture(t,undefined,plansInstance);
    const keys = [...outsideProjects,...insideProjects].map(([key]) => key);
    await f.db.pool.query(
      `INSERT INTO project_members(project_id,user_id,role) SELECT id,$1::uuid,'member' FROM projects WHERE key=ANY($2::text[])`,
      [f.member.id,keys]);
    const {rows:[small]} = await f.db.pool.query<{id:string}>("SELECT id FROM projects WHERE key='SMALLC'");
    const plans = new Map<string,Plan>();
    for (const [name,q] of Object.entries(filters)) {
      const filter = await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{name:'План: ' + name,q}),201);
      plans.set(name,await response<Plan>(await f.request(f.member,'/plans','POST',{name,sources:[{kind:'filter',id:filter.id}]}),201));
      if (name === 'mixedFields') plans.set('filterAndProject',await response<Plan>(await f.request(f.member,'/plans','POST',{
        name:'Фильтр и проект',sources:[{kind:'filter',id:filter.id},{kind:'project',id:small!.id}],
      }),201));
    }
    await analyzePerfTables(f.db.pool,mode,plansInstanceTables);
    for (const plan of plans.values()) {
      const team = {id:randomUUID(),name:'Сменная бригада',teamId:null,boardId:null,unit:'points',capacity:100,members:8,iterationDays:14};
      const iteration = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Терминал',start:'2029-01-01',end:'2029-12-31',capacity:null};
      await response(await f.request(f.member,'/plans/' + plan.id + '/planning','PUT',{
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
    const totals = new Map<string,number>();
    for (const phase of ['links','no links']) {
      if (phase === 'no links') {
        await f.db.pool.query('DELETE FROM issue_links');
        await analyzePerfTables(f.db.pool,mode,plansInstanceTables);
      }
      for (const [name,plan] of plans) {
        const summary = await response<PlanWorkSummary>(await f.request(f.member,'/plans/' + plan.id + '/summary'),200);
        const page = await response<Page<PlanWorkItem>>(await f.request(f.member,'/plans/' + plan.id + '/items?limit=50'),200);
        t.diagnostic(phase + ' ' + name + ' ' + JSON.stringify(summary));
        assert.ok(summary.total > 4096,name + ' must take the broad plan path');
        assert.equal(page.items.length,50);
        if (totals.has(name)) assert.equal(summary.total,totals.get(name));
        else totals.set(name,summary.total);
      }
      for (let index = 0; index < 13; index++) for (const [name,plan] of plans) {
        const base = '/plans/' + plan.id;
        await sample(phase + ' ' + name + ' summary',base + '/summary',index);
        await sample(phase + ' ' + name + ' page',base + '/items?limit=50',index);
        await sample(phase + ' ' + name + ' dependencies',base + '/dependencies?limit=50',index);
        await sample(phase + ' ' + name + ' capacity',base + '/capacity',index);
      }
    }
    assert.ok(totals.get('filterAndProject')! > totals.get('mixedFields')!);
    const measurements = Object.entries(times).map(([name,values]) => [name,p95(values)] as const);
    t.diagnostic(mode + ' run ' + run + ': ' + measurements.map(([name,ms]) => name + ' p95 ' + ms.toFixed(1) + ' ms').join(', '));
    const exceeded = measurements.filter(([,ms]) => ms > 300);
    assert.deepEqual(exceeded,[],'endpoint p95 exceeded its budget');
  });
});
