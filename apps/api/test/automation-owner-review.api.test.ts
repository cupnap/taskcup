import {registerAutomationAction} from '../src/modules/automation/registry';
import assert from 'node:assert/strict';
import test from 'node:test';
import {localizationText,type AppLocale,type AutomationRule,type Issue} from '@taskcup/shared';
import {until} from './fixtures/webhooks';
import {MailNotices} from '../src/modules/mail';
import {AutomationWorker} from '../src/modules/automation/worker';
import {AutomationNotices} from '../src/modules/automation/notices';
import {issueFixture,response} from './issues-fixture';

test('queued manual rule is paused once when its owner loses the project and a verified owner is notified',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const path='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<AutomationRule>(await f.request(f.admin,path,'POST',{name:'Проверка',ownerId:f.member.id,
    trigger:{kind:'manual'},steps:[{kind:'comment',body:'Готово'}]}),201);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Ожидает исполнения'}),201);
  const run=await response<{id:string}>(await f.request(f.admin,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.member.id]);
  await f.db.pool.query('DELETE FROM project_members WHERE user_id=$1 AND project_id=$2',[f.member.id,f.main.id]);
  await worker.tick();
  const state=await response<AutomationRule>(await f.request(f.admin,path+'/'+rule.id),200);
  assert.equal(state.enabled,false);
  assert.equal((await f.db.pool.query('SELECT status FROM automation_runs WHERE id=$1',[run.id])).rows[0]!.status,'skipped');
  assert.equal((await f.db.pool.query("SELECT FROM mail_delivery WHERE notice_template='automation.paused' AND user_id=$1",[f.member.id])).rowCount,1);
});

test('membership change pauses an idle manual rule and its notification contains no restricted project data',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/automation/rules';
  const input={name:'Внутренний проект перевозок',ownerId:f.member.id,notifyOnError:false,
    trigger:{kind:'manual'},steps:[{kind:'comment',body:'Готово'}]};
  const rule=await response<AutomationRule>(await f.request(f.admin,path,'POST',input),201);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.member.id]);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/members/'+f.member.id,'DELETE'),204);
  const notice=await until(async()=>(await f.db.pool.query<{ref:string}>(`SELECT notice_reference AS ref FROM mail_delivery
    WHERE user_id=$1 AND notice_template='automation.paused'`,[f.member.id])).rows[0],'pause notice');
  const render=(language: AppLocale = 'ru')=>f.app.get(MailNotices).render('automation.paused',notice.ref,
    {id:f.member.id,sysadmin:false,sessionId:'',language},f.db.pool);
  assert.match((await render())!.text,/приостановлено/);
  assert.ok(!(await render())!.text.includes(input.name));
  for (const language of ['de', 'id', 'fa'] as const) {
    const mail = await render(language);
    assert.equal(mail?.subject, localizationText(language, 'notice.automation.paused.subject'));
    assert.equal(mail?.text, localizationText(language, 'notice.automation.paused.body'));
    assert.ok(mail?.html?.includes('lang="' + language + '"'));
    assert.ok(!mail?.text.includes(input.name));
  }

  assert.equal((await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[rule.id])).rowCount,0);
  const paused=await response<AutomationRule>(await f.request(f.admin,path+'/'+rule.id),200);
  assert.equal(paused.enabled,false);
  await response(await f.request(f.admin,path+'/'+rule.id,'PUT',{...input,ownerId:f.admin.id,version:paused.version}),200);
  assert.equal(await render(),undefined);
});

test('revoking a session keeps an active owner’s rule, deactivating the owner pauses it without sending mail',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const path='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<AutomationRule>(await f.request(f.admin,path,'POST',{name:'Проверка доступа',ownerId:f.member.id,
    trigger:{kind:'manual'},steps:[{kind:'comment',body:'Готово'}]}),201);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.member.id]);
  const revoked={type:'session.revoked' as const,id:rule.id,payload:{userId:f.member.id}};
  const notices=f.app.get(AutomationNotices);
  await notices.enqueue(revoked);
  const current=()=>f.request(f.admin,path+'/'+rule.id).then(res=>response<AutomationRule>(res,200));
  assert.equal((await current()).enabled,true);
  await response(await f.request(f.admin,'/users/'+f.member.id,'PATCH',{active:false}),200);
  await notices.enqueue(revoked);
  assert.equal((await current()).enabled,false);
  assert.equal((await f.db.pool.query("SELECT FROM mail_delivery WHERE notice_template='automation.paused' AND user_id=$1",[f.member.id])).rowCount,0);
});

test('queued issue-less rules require current product access for both actor and owner before extension actions',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const directory='/permissions/directory';
  const group=await response<{id:string}>(await f.request(f.admin,directory+'/groups','POST',{name:'Работники склада'}),201);
  await response(await f.request(f.admin,directory+'/groups/'+group.id,'PATCH',{productAccess:true}),200);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.member.id]);
  const action='admission.review';
  t.after(registerAutomationAction(action,async({tx,rule})=>{
    await tx.client.query('INSERT INTO permission_groups(name) VALUES($1)',[rule.name]);
  }));
  const steps=JSON.stringify([{kind:'extension',name:action,config:{}}]);
  const names=['Допущены оба','Отозван владелец','Отозван исполнитель'];
  const rules=[];
  for (const [i,name] of names.entries()) {
    const {rows:[r]}=await f.db.pool.query<{id:string}>(`INSERT INTO automation_rules(name,actor_id,owner_id,enabled,
      notify_on_error,trigger,steps,scheduled_minute) VALUES($1,$2,$3,true,false,'{"kind":"scheduled","cron":"0 9 * * 1-5"}', $4,'infinity') RETURNING id`,
      [name,i===2?f.member.id:f.admin.id,i===1?f.member.id:f.admin.id,steps]);
    rules.push(r!.id);
    await f.db.pool.query(`INSERT INTO automation_runs(rule_id,rule_version,source,context)
      VALUES($1,1,'schedule:2026-11-29','{"event":"scheduled"}')`,[r!.id]);
  }
  await response(await f.request(f.admin,directory+'/product-access','PATCH',{required:true}),200);
  assert.equal((await f.request(f.member,'/profile')).status,401);
  while (await worker.tick()) { /* drain the three committed runs */ }
  const allowed=await f.db.pool.query<{name:string}>('SELECT name FROM permission_groups WHERE name=ANY($1::text[])',[names]);
  assert.deepEqual(allowed.rows.map(({name})=>name),[names[0]]);
  const {rows}=await f.db.pool.query<{id:string;enabled:boolean;status:string}>(`SELECT r.id,r.enabled,j.status
    FROM automation_rules r JOIN automation_runs j ON j.rule_id=r.id WHERE r.id=ANY($1::uuid[])`,[rules]);
  const state=new Map(rows.map(r=>[r.id,[r.enabled,r.status]]));
  assert.deepEqual(rules.map(id=>state.get(id)),[[true,'success'],[false,'skipped'],[true,'failed']]);
  assert.equal((await f.db.pool.query("SELECT FROM mail_delivery WHERE user_id=$1 AND notice_template='automation.paused'",[f.member.id])).rowCount,0);
});
