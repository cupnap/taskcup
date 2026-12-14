import assert from 'node:assert/strict';
import test from 'node:test';
import {AutomationScheduler} from '../src/modules/automation/scheduler';
import {AutomationWorker} from '../src/modules/automation/worker';
import {issueFixture,response} from './issues-fixture';

test('legacy invalid schedule pauses once and lets the next due rule run',async t=>{
  const f=await issueFixture(t);
  const scheduler=f.app.get(AutomationScheduler);
  await scheduler.onModuleDestroy();
  await f.app.get(AutomationWorker).onModuleDestroy();
  const path='/projects/'+f.main.id+'/automation/rules';
  const create=async(name:string)=>response<{id:string}>(await f.request(f.admin,path,'POST',{name,
    trigger:{kind:'scheduled',cron:'*/5 * * * *'},steps:[{kind:'comment',body:'Готово'}]}),201);
  const legacy=await create('Старый формат'),regular=await create('Действующее расписание');
  await f.db.pool.query(`UPDATE automation_rules SET scheduled_minute=now()-interval '1 hour' WHERE id=$1`,[regular.id]);
  await f.db.pool.query(`UPDATE automation_rules SET trigger=$2,scheduled_minute=now()-interval '2 hours' WHERE id=$1`,
    [legacy.id,{kind:'scheduled',cron:'* * * * * ?'}]);
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(await scheduler.tick(),false);
  assert.deepEqual((await f.db.pool.query(`SELECT r.enabled,j.status,j.code FROM automation_runs j JOIN automation_rules r ON r.id=j.rule_id
    WHERE r.id=$1`,[legacy.id])).rows,[{enabled:false,status:'failed',code:'AUTOMATION_SCHEDULE_INVALID'}]);
  assert.equal((await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[regular.id])).rowCount,1);
});

test('scheduled TQL intersects owner and actor visibility before the fan-out limit',async t=>{
  const f=await issueFixture(t);
  const scheduler=f.app.get(AutomationScheduler);
  await scheduler.onModuleDestroy();
  await f.app.get(AutomationWorker).onModuleDestroy();
  const path='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<{id:string;actorId:string}>(await f.request(f.admin,path,'POST',{
    name:'Утренний реестр',actorMode:'automation',trigger:{kind:'scheduled',cron:'*/5 * * * *',tql:'summary = "Доставка"'},
    steps:[{kind:'comment',body:'Проверено'}]}),201);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/members','POST',{userId:rule.actorId,role:'member'}),201);
  const visible=await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Доставка'}),201);
  for(const [role,start,count] of [['member',100,1001],['admin',1200,1]] as const){
    const {rows:[level]}=await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,$2,ARRAY[$3]::text[]) RETURNING id`,[f.main.id,role,'role:'+role]);
    await f.db.pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,security_level_id)
      SELECT i.project_id,n,i.type_id,i.status_id,i.priority_id,i.title,i.author_id,$2 FROM issues i
      CROSS JOIN generate_series($3::int,$4::int) n WHERE i.id=$1`,[visible.id,level!.id,start,start+count-1]);
  }
  await f.db.pool.query("UPDATE automation_rules SET scheduled_minute=now()-interval '1 day' WHERE id=$1",[rule.id]);
  assert.equal(await scheduler.tick(),true);
  assert.deepEqual((await f.db.pool.query('SELECT issue_id,status FROM automation_runs WHERE rule_id=$1',[rule.id])).rows,
    [{issue_id:visible.id,status:'queued'}]);
});
