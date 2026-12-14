import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {AutomationRun,Page} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';

test('journal paginates only readable runs, including issue-less schedules, across hidden targets and tied timestamps',async t=>{
  const f=await issueFixture(t);
  const rule=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',
    {name:'Сверка рейсов',trigger:{kind:'manual'},steps:[{kind:'comment',body:'Проверено'}]}),201);
  const item=async(title:string)=>response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title}),201);
  const seen=await item('Видимая задача'),hidden=await item('Закрытый маршрут');
  const access=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
    {name:'Для диспетчера',principals:['user:'+f.member.id]}),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[hidden.id,access.id]);
  const seed=async(i:number,issueId:string|null,targets:(string|null)[],ruleId=rule.id)=>{
    const id='00000000-0000-4000-8000-'+String(i).padStart(12,'0');
    await f.db.pool.query(`INSERT INTO automation_runs(id,rule_id,rule_version,source,issue_id,created_at,status,trace)
      VALUES($1,$2,1,$3,$4,'2025-08-15T01:03:55Z','success',$5)`,[id,ruleId,randomUUID(),issueId,
      JSON.stringify(targets.map((issueId,step)=>({step,issueId})))]);
    return id;
  };
  const first=await seed(7,null,[]);
  await seed(6,seen.id,[hidden.id]);
  const second=await seed(5,seen.id,[null,seen.id,seen.id]);
  await seed(4,hidden.id,[seen.id]);
  await seed(3,null,[randomUUID()]);
  const third=await seed(2,null,[seen.id]);
  const {rows:[global]}=await f.db.pool.query<{id:string}>(`INSERT INTO automation_rules(name,enabled,actor_id,owner_id,notify_on_error,trigger,steps)
    SELECT name,enabled,actor_id,owner_id,notify_on_error,trigger,steps FROM automation_rules WHERE id=$1 RETURNING id`,[rule.id]);
  const globalRun=await seed(8,seen.id,[],global!.id);
  for (const path of ['/automation/runs','/automation/rules/'+rule.id+'/runs']) {
    const url='/projects/'+f.main.id+path+'?limit=2';
    const page=await response<Page<AutomationRun>>(await f.request(f.admin,url),200);
    assert.deepEqual(page.items.map(r=>r.id),[first,second]);
    assert.equal(page.items[0]!.issueKey,null);
    assert.deepEqual(page.items[1]!.trace.map(r=>r.issueKey),[null,seen.key,seen.key]);
    assert.ok(page.nextCursor);
    const last=await response<Page<AutomationRun>>(await f.request(f.admin,url+'&cursor='+page.nextCursor),200);
    assert.deepEqual(last.items.map(r=>r.id),[third]);
    assert.equal(last.nextCursor,null);
  }
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const globalPage=await response<Page<AutomationRun>>(await f.request(f.admin,'/admin/automation/runs?limit=10'),200);
  assert.deepEqual(globalPage.items.map(run=>run.id),[globalRun,first,second,third]);
});

test('a project-wide reader only sees journal entries whose cross-project targets are readable',async t=>{
  const f=await issueFixture(t);
  const other=await f.project('DEPO',f.outsider);
  const visible=await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Заявка со склада'}),201);
  const target=await response<{id:string}>(await f.request(f.outsider,'/projects/'+other.id+'/issues','POST',{title:'Встречная заявка'}),201);
  const rule=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',
    {name:'Сверка складов',trigger:{kind:'manual'},steps:[{kind:'comment',body:'Проверено'}]}),201);
  const trace=JSON.stringify([{step:0,issueId:target.id}]);
  await f.db.pool.query(`INSERT INTO automation_runs(rule_id,rule_version,source,issue_id,trace)
    VALUES($1,1,'local',$2,$3),($1,1,'moved',$4,'[]')`,[rule.id,visible.id,trace,target.id]);
  const path='/projects/'+f.main.id+'/automation/rules/'+rule.id+'/runs';
  assert.deepEqual((await response<Page<AutomationRun>>(await f.request(f.admin,path),200)).items,[]);
  await response(await f.request(f.outsider,'/projects/'+other.id+'/members','POST',{userId:f.admin.id,role:'viewer'}),201);
  assert.equal((await response<Page<AutomationRun>>(await f.request(f.admin,path),200)).items.length,2);
});
