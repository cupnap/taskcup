import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {BoardSummary,Issue,Page} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture,response} from './issues-fixture';
import {perfProject,perfSources} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const projects=[
  {key:'DEPOT',classification:'public',count:80_000},
  {key:'PORT',classification:'confidential',count:70_000},
  {key:'RAIL',classification:'restricted',count:50_000},
] as const;
const tables=['issues','projects','query_documents'];
const dataset:TestDataset={
  name:'policies200k',sources:[__filename,...perfSources],
  async build(db){
    await disablePerfAutoAnalyze(db,tables);
    for (const project of projects) {
      const {id}=await seedPerfIssues(db,project.key,project.count,{analyze:false});
      await db.query('UPDATE projects SET classification=$2 WHERE id=$1',[id,project.classification]);
    }
  },
};
for (const mode of perfStatsModes()) {
  test('policy-aware pages meet HTTP p95 budgets at 200,000 issues ('+mode+')',async t=>{
    const f=await issueFixture(t,undefined,dataset);
    const depot=await perfProject(f.db.pool,'DEPOT');
    await f.db.pool.query(`INSERT INTO project_members(project_id,user_id,role)
      SELECT id,$1,'admin' FROM projects WHERE key=ANY($2::text[])`,[f.admin.id,projects.map(p=>p.key)]);
    const board=await response<BoardSummary>(await f.request(f.admin,'/projects/'+depot.id+'/boards','POST',
      {name:'Рейсы грузового терминала',kind:'kanban'}),201);
    await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action IN ('issue.view','board.view','project.view')");
    const rule={name:'Закрытый грузовой реестр',blocks:['anonymous'],projectIds:[],classifications:['restricted'],exceptProjectIds:[]};
    await f.db.pool.query('UPDATE policy_settings SET anonymous=true,data_rules=$1',[JSON.stringify([rule])]);
    await analyzePerfTables(f.db.pool,mode,tables);
    const volumes=await f.db.pool.query<{classification:string;count:number}>(`SELECT p.classification,count(*)::integer AS count
      FROM issues i JOIN projects p ON p.id=i.project_id GROUP BY p.classification`);
    assert.deepEqual(new Map(volumes.rows.map(p=>[p.classification,p.count])),new Map(projects.map(p=>[p.classification,p.count])));
    const checks=[
      {name:'list',path:()=>'/projects/'+depot.id+'/issues?limit=50',budget:300},
      {name:'card',path:(sample:number)=>'/issues/DEPOT-'+(1+sample*1789),budget:100},
      {name:'board',path:()=>'/boards/'+board.id+'/cards?limit=50',budget:300},
      {name:'search',path:()=>'/query/search?limit=50',budget:300},
      {name:'classification',path:()=>'/query/search?'+new URLSearchParams({
        q:'classification != restricted ORDER BY classification ASC',limit:'50',
      }),budget:300},
    ];
    for (let run=1;run<=3;run++) await t.test('run '+run,async sub=>{
      for (const principal of ['member','visitor']) {
        const samples=checks.map(()=>[] as number[]);
        for (let sample=0;sample<24;sample++) for (const [idx,check] of checks.entries()) {
          const start=performance.now();
          const call=principal==='member' ? f.request(f.admin,check.path(sample)) : fetch(f.base+check.path(sample));
          const data=await response<Page<Issue>&{count?:number}|Issue>(await call,200);
          const elapsed=performance.now()-start;
          if ('items' in data) {
            assert.equal(data.items.length,50,check.name);
            if (check.name==='classification') {
              assert.equal(data.count,150_000);
              assert.ok(data.items.every(item=>item.key.startsWith('PORT-')));
            } else if (check.name==='search') assert.equal(data.count,principal==='member'?200_000:150_000);
          } else assert.ok(data.key.startsWith('DEPOT-'));
          if (sample>=4) samples[idx]!.push(elapsed);
        }
        const metrics=checks.map(({name,budget},idx)=>({name,budget,p95:samples[idx]!.sort((a,b)=>a-b)[18]!}));
        sub.diagnostic(principal+' '+metrics.map(m=>m.name+'='+m.p95.toFixed(1)+'ms').join(' '));
        for (const m of metrics) assert.ok(m.p95<m.budget,m.name+' '+principal+' p95 '+m.p95+' ms');
      }
    });
  });
}
