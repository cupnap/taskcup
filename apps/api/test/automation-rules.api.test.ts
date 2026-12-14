import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture, response} from './issues-fixture';

test('project administrator creates an audited rule, member is denied and outsiders cannot discover it', async t => {
  const f = await issueFixture(t);
  const path = '/projects/'+f.main.id+'/automation/rules';
  const input = {name:'Комментарий при создании', trigger:{kind:'events',events:['issue.created']},
    steps:[{kind:'comment',body:'Готово: {{issue.summary}}'}]};
  const rule = await response<{id:string;actorId:string;ownerId:string}>(await f.request(f.admin,path,'POST',input),201);
  assert.equal(rule.actorId, f.admin.id);
  assert.equal(rule.ownerId, f.admin.id);
  assert.equal((await f.request(f.member,path,'POST',input)).status,403);
  assert.equal((await f.request(f.outsider,path+'/'+rule.id)).status,404);
  assert.equal((await f.request(f.admin,path,'POST',{...input,steps:[]})).status,400);
  assert.equal((await f.request(f.admin,path,'POST',{...input,actorId:f.outsider.id})).status,403);
  const page = await response<{items:{id:string}[]}>(await f.request(f.admin,path),200);
  assert.deepEqual(page.items.map(item => item.id),[rule.id]);
  assert.equal((await f.db.pool.query("SELECT 1 FROM audit_entries WHERE action='automation.manage' AND object_id=$1",[rule.id])).rowCount,1);
});

test('project rule stores organizational metadata and protects concurrent changes', async t => {
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/automation/rules';
  const input={name:'Назначение после проверки',folder:'Входящие задачи',labels:['Сервис','Команда'],
    trigger:{kind:'events',events:['issue.created']},steps:[{kind:'comment',body:'Задача принята'}]};
  const rule=await response<{id:string;version:number;folder:string;labels:string[]}>(await f.request(f.admin,path,'POST',input),201);
  assert.equal(rule.folder,input.folder);
  assert.deepEqual(rule.labels,input.labels);
  assert.equal((await f.request(f.admin,path,'POST',{...input,labels:['Сервис','Сервис']})).status,400);
  assert.equal((await f.request(f.member,path+'/'+rule.id,'PUT',{...input,version:rule.version,enabled:false})).status,403);
  assert.equal((await f.request(f.outsider,path+'/'+rule.id)).status,404);
  const update=await response<{enabled:boolean;folder:string|null;labels:string[]}>(await f.request(f.admin,path+'/'+rule.id,'PUT',
    {...input,version:rule.version,enabled:false,folder:null,labels:[]}),200);
  assert.deepEqual([update.enabled,update.folder,update.labels],[false,null,[]]);
  assert.equal((await f.request(f.admin,path+'/'+rule.id,'PUT',{...input,version:rule.version})).status,409);
});
