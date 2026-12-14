import assert from 'node:assert/strict';
import test from 'node:test';
import type {AutomationRule} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';

test('rule chaining is opt-in and the option survives a read',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/automation/rules';
  const input={name:'Согласование',trigger:{kind:'manual'},steps:[{kind:'comment',body:'OK'}]};
  const rule=await response<{id:string;allowRuleTrigger:boolean}>(await f.request(f.admin,path,'POST',input),201);
  assert.equal(rule.allowRuleTrigger,false);
  const enabled=await response<{id:string}>(await f.request(f.admin,path,'POST',{...input,allowRuleTrigger:true}),201);
  assert.equal((await response<{allowRuleTrigger:boolean}>(await f.request(f.admin,path+'/'+enabled.id),200)).allowRuleTrigger,true);
});

test('a valid project TQL literal can be saved before granting the service account a role',async t=>{
  const f=await issueFixture(t);
  const {rows:[status]}=await f.db.pool.query<{id:string}>('SELECT id FROM issue_statuses WHERE project_id=$1 AND is_default',[f.main.id]);
  const rule=await response<AutomationRule>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',{
    name:'Проверка статуса',actorMode:'automation',trigger:{kind:'scheduled',cron:'*/5 * * * *',tql:'status = "'+status!.id+'"'},
    steps:[{kind:'comment',body:'Готово'}]}),201);
  assert.equal((await f.db.pool.query('SELECT FROM project_members WHERE user_id=$1',[rule.actorId])).rowCount,0);
});
