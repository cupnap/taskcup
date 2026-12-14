import assert from 'node:assert/strict';
import test from 'node:test';
import type {AutomationRun,Issue,Page} from '@taskcup/shared';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';
import {until} from './fixtures/webhooks';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const tables=['projects','project_members','issues','automation_rules','automation_runs'];

for (const mode of perfStatsModes()) test('global automation journal filters 9000 restricted runs across 3001 accessible projects ('+mode+')',async t=>{
  const f=await issueFixture(t);
  await disablePerfAutoAnalyze(f.db.pool,tables);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:member') WHERE action='automation.manage'");
  const project='/projects/'+f.main.id+'/automation';
  const {id:restrictedRule}=await response<{id:string}>(await f.request(f.member,project+'/rules','POST',{
    name:'Учёт работ диспетчеров',trigger:{kind:'events',events:['worklog.created']},
    steps:[{kind:'log',message:'Проверено: {{worklog.timeSpentSeconds}} с'}],
  }),201);
  const {id:publicRule}=await response<{id:string}>(await f.request(f.admin,project+'/rules','POST',{
    name:'Открытый журнал отгрузок',trigger:{kind:'manual'},steps:[{kind:'log',message:'Принято'}],
  }),201);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Приёмка поддонов на складе'}),201);
  await response(await f.request(f.member,'/issues/'+issue.key+'/worklogs','POST',{
    seconds:1800,startedAt:'2026-10-20T08:00:00Z',comment:'Сверка закрытого реестра',visibility:{kind:'role',id:'member'},
  }),201);
  const worklog=await until(async()=>(await f.db.pool.query<{id:string;worklog_restriction:string;created_at:Date}>(`SELECT id,worklog_restriction,created_at
    FROM automation_runs WHERE rule_id=$1 AND status='success'`,[restrictedRule])).rows[0],'The restricted worklog run did not finish');
  assert.equal(worklog.worklog_restriction,'role:member');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1)',[[f.admin.id,f.member.id]]);
  const get=(actor:IssueTestUser,path:string)=>f.request(actor,path+'?limit=50').then(res=>response<Page<AutomationRun>>(res,200));
  const global='/admin/automation';
  for(const scope of [project,global]){
    const path=scope+'/rules/'+restrictedRule+'/runs';
    assert.deepEqual((await get(f.member,path)).items.map(row=>row.id),[worklog.id]);
    assert.deepEqual((await get(f.admin,path)).items,[]);
  }
  assert.equal((await f.request(f.outsider,project+'/runs')).status,404);
  assert.equal((await f.request(f.admin,global+'/runs?limit=invalid')).status,400);

  for(let first=1;first<=3000;first+=100){
    await f.db.pool.query(`WITH added AS (
      INSERT INTO projects(key,name,lead_id)
        SELECT 'W'||n,'Склад отгрузки '||n,$1 FROM generate_series($2::int,$2::int+99) n RETURNING id
    ) INSERT INTO project_members SELECT id,$1,'admin' FROM added`,[f.admin.id,first]);
  }
  for(let first=1;first<=9999;first+=500){
    await f.db.pool.query(`INSERT INTO automation_runs(
      rule_id,rule_version,source,project_id,issue_id,status,steps,trace,worklog_restriction,created_at
    ) SELECT CASE WHEN n<=1000 THEN $1::uuid ELSE $2::uuid END,1,'history:'||n,$3,$4,'success',2,
      jsonb_build_array(jsonb_build_object('step',0,'kind','log','outcome','completed','issueId',$4::uuid)),
      CASE WHEN n>1000 THEN 'role:member' END,$6::timestamptz-(10001-n)*interval '1 second'
    FROM generate_series($5::int,$5::int+499) n`,[publicRule,restrictedRule,f.main.id,issue.id,first,worklog.created_at]);
  }
  await analyzePerfTables(f.db.pool,mode,tables);
  for(let run=1;run<=3;run++){
    const times:number[]=[];
    for(let sample=0;sample<24;sample++){
      const start=performance.now();
      const page=await get(f.admin,global+'/runs');
      if(sample>=4)times.push(performance.now()-start);
      assert.equal(page.items.length,50);
      assert.ok(page.items.every(row=>row.ruleId===publicRule && row.issueKey===issue.key));
    }
    const p95=times.sort((a,b)=>a-b)[Math.ceil(times.length*.95)-1]!;
    t.diagnostic(mode+' run '+run+' global journal p95 '+p95.toFixed(2)+' ms');
    assert.ok(p95<100,'Global journal p95 exceeds 100 ms');
  }
  const allowed=await get(f.member,global+'/runs');
  assert.equal(allowed.items.length,50);
  assert.ok(allowed.items.every(row=>row.ruleId===restrictedRule));
  assert.equal(allowed.items[0]!.id,worklog.id);
});
