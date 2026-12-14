import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue,Retroscan} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';

const dataset = perfIssues('RETRO',200_000);

for (const mode of perfStatsModes()) test('issue writes keep their p95 budget while a DLP retroscan walks 200k issues ('+mode+' statistics)',async t=>{
  const f = await issueFixture(t,undefined,dataset);
  const project = await perfProject(f.db.pool,'RETRO');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[project.id,f.member.id]);
  await analyzePerfTables(f.db.pool,mode,['issues']);
  const job = await response<Retroscan>(await f.request(f.admin,'/admin/security-detect/retroscans','POST',{projectId:project.id}),201);
  assert.ok(job.total>=200_000);
  const p95 = (values:number[]) => values.sort((a,b)=>a-b)[Math.ceil(values.length*0.95)-1]!;
  let before = 0;
  for (let run=1;run<=3;run++) {
    const create:number[] = [];
    const edit:number[] = [];
    for (let i=0;i<30;i++) {
      let begin = performance.now();
      const issue = await response<Issue>(await f.request(f.member,'/projects/'+project.id+'/issues','POST',{
        title:'Поставка во время сканирования '+run+'-'+i,description:'Проверка склада '+i,
      }),201);
      create.push(performance.now()-begin);
      begin = performance.now();
      await response(await f.request(f.member,'/issues/'+issue.key,'PATCH',{description:'Сверка '+i,descriptionVersion:issue.descriptionVersion}),200);
      edit.push(performance.now()-begin);
    }
    const progress = await response<Retroscan>(await f.request(f.admin,'/admin/security-detect/retroscans/'+job.id),200);
    t.diagnostic(`retroscan 200K ${mode} run=${run} create p95=${p95(create).toFixed(2)}ms edit p95=${p95(edit).toFixed(2)}ms `+
      `scanned=${progress.processed}`);
    assert.ok(progress.processed>before,'the retroscan advanced during the run');
    before = progress.processed;
    assert.ok(p95(create)<300);
    assert.ok(p95(edit)<300);
  }
});
