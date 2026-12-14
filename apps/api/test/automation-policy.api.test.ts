import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import test from 'node:test';
import {automationLimitsSchema,type AutomationRule,type Issue} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';
import {until} from './fixtures/webhooks';
import {insertApiToken} from '../src/modules/tokens';

test('built-in actor runs only after an explicit project role grant and keeps the project administrator as owner',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/automation/rules';
  const input={name:'Системное подтверждение',actorMode:'automation',ownerId:f.admin.id,
    trigger:{kind:'manual'},steps:[{kind:'comment',body:'Принято'}]};
  assert.equal((await f.request(f.admin,path,'POST',{...input,ownerId:f.member.id})).status,403);
  const r=await response<AutomationRule>(await f.request(f.admin,path,'POST',input),201);
  assert.notEqual(r.actorId,f.admin.id);
  assert.equal(r.ownerId,f.admin.id);
  const {rows:[actor]}=await f.db.pool.query('SELECT service_account,sysadmin FROM users WHERE id=$1',[r.actorId]);
  assert.deepEqual(actor,{service_account:true,sysadmin:false});
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/members','POST',{userId:r.actorId,role:'member'}),201);
  const members=await response<{items:{id?:string;userId?:string;role:string}[]}>(await f.request(f.admin,'/projects/'+f.main.id+'/members'),200);
  assert.ok(members.items.some(member=>(member.userId??member.id)===r.actorId && member.role==='member'));
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Карточка актора'}),201);
  await response(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+r.id+'/run','POST',{}),202);
  await until(async()=>(await f.db.pool.query('SELECT id FROM issue_comments WHERE issue_id=$1 AND author_id=$2',[issue.id,r.actorId])).rows[0],'comment by service actor');
  const updated=await response<AutomationRule>(await f.request(f.admin,path+'/'+r.id,'PUT',{...input,version:r.version,ownerId:f.admin.id}),200);
  assert.equal(updated.actorId,r.actorId);
  assert.equal((await f.request(f.admin,path+'/'+r.id,'PUT',{...input,version:r.version})).status,409);
  assert.equal((await f.request(f.admin,path,'POST',{...input,scope:{kind:'global'}})).status,400);
  assert.equal((await f.request(f.admin,path,'POST',{...input,trigger:{kind:'scheduled',cron:'0 8 * * *',tql:'priority = )'}})).status,400);
});

test('automation API, OpenAPI and shared schemas expose no plans or overage',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const site='/admin/automation';
  const project='/projects/'+f.main.id+'/automation';
  const legacy=/"(?:free|standard|premium|enterprise|dc|plan|allowOverage|overageSteps|overageCostUsd)"/i;
  const usage=await response<{monthlyLimit:number|null}>(await f.request(f.admin,site+'/usage'),200);
  assert.doesNotMatch(JSON.stringify(usage),legacy);
  assert.equal(usage.monthlyLimit,null);
  const projectUsage=await response(await f.request(f.admin,project+'/usage'),200);
  assert.doesNotMatch(JSON.stringify(projectUsage),legacy);
  type Operation={'x-token-scopes':string[];responses:Record<string,unknown>};
  const {paths}=await response<{paths:Record<string,Record<string,Operation>>}>(await f.request(f.admin,'/openapi.json'),200);
  const automationPaths=Object.fromEntries(Object.entries(paths).filter(([path])=>/\/automation\/(limits|usage)$/.test(path)));
  // Each resource is also published under the Jira-compatible REST root.
  assert.deepEqual(Object.keys(automationPaths).filter(path=>!path.startsWith('/rest/')).length,4);
  assert.deepEqual(Object.keys(automationPaths).filter(path=>path.startsWith('/rest/')).map(path=>path.replace('/rest/api/3/taskcup','')).sort(),
    Object.keys(automationPaths).filter(path=>!path.startsWith('/rest/')).sort());
  assert.doesNotMatch(JSON.stringify(automationPaths),legacy);
  const sitePut=paths[site+'/limits']?.put;
  const projectPut=paths['/projects/{projectId}/automation/limits']?.put;
  assert.deepEqual(sitePut?.['x-token-scopes'],['system:admin']);
  assert.deepEqual(projectPut?.['x-token-scopes'],['project:admin']);
  assert.ok(sitePut?.responses['409']);
  assert.ok(projectPut?.responses['409']);
  for(const plan of ['free','standard','premium','enterprise','dc']){
    assert.equal(automationLimitsSchema.safeParse({plan,monthlyLimit:4}).success,false);
    assert.equal(automationLimitsSchema.safeParse({plan,monthlyLimit:4,version:0}).success,false);
    await rejected(await f.request(f.admin,site+'/limits','PUT',{plan,monthlyLimit:4,version:0}),400,'INVALID_INPUT');
  }
  const input={monthlyLimit:4,version:0};
  await rejected(await f.request(f.member,site+'/limits','PUT',input),403,'FORBIDDEN');
  await rejected(await f.request(f.member,project+'/limits','PUT',{...input,inherit:false}),403,'FORBIDDEN');
  const missing='/projects/'+randomUUID()+'/automation';
  const hidden=await response(await f.request(f.outsider,project+'/usage'),404);
  assert.deepEqual(await response(await f.request(f.outsider,missing+'/usage'),404),hidden);
  for(const path of [project,missing])
    assert.deepEqual(await response(await f.request(f.outsider,path+'/limits','PUT',{...input,inherit:false}),404),hidden);
  await rejected(await f.request(f.admin,site+'/limits','PUT',{...input,monthlyLimit:-1}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,project+'/limits','PUT',{...input,inherit:true}),400,'INVALID_INPUT');
});

test('monthly site limit counts executions and publishes 80 and 100 percent once',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const path='/admin/automation';
  await response(await f.request(f.admin,path+'/limits','PUT',{monthlyLimit:5,version:0}),200);
  await rejected(await f.request(f.admin,path+'/limits','PUT',{monthlyLimit:20,version:0}),409,'AUTOMATION_LIMITS_CHANGED');
  const input={name:'Реестр',scope:{kind:'projects',projectIds:[f.main.id]},trigger:{kind:'manual'}};
  const comment={kind:'comment',body:'Согласовано'};
  const r=await response<AutomationRule>(await f.request(f.admin,path+'/rules','POST',{...input,steps:[comment,comment]}),201);
  const empty=await response<AutomationRule>(await f.request(f.admin,path+'/rules','POST',{...input,steps:[
    {kind:'condition',condition:{kind:'field',field:'summary',operator:'equals',value:'Несовпадение'}},comment]}),201);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Лимит склада'}),201);
  async function run(rule:AutomationRule,status:string){
    const {id}=await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
    const result=await until(async()=>(await f.db.pool.query<{status:string}>("SELECT status FROM automation_runs WHERE id=$1 AND status<>'queued'",[id])).rows[0],'metering');
    assert.equal(result.status,status);
  }
  await run(empty,'skipped');
  for(let i=0;i<5;i++)await run(r,'success');
  await run(r,'limited');
  await run(empty,'skipped');
  const usage=await response<{executions:number;steps:number;monthlyLimit:number}>(await f.request(f.admin,path+'/usage'),200);
  assert.deepEqual([usage.executions,usage.steps,usage.monthlyLimit],[5,15,5]);
  const thresholds=await f.db.pool.query("SELECT payload->>'threshold' AS value FROM outbox_events WHERE type='automation.usage.threshold' ORDER BY position");
  assert.deepEqual(thresholds.rows.map(x=>x.value),['80','100']);
  await response(await f.request(f.admin,path+'/limits','PUT',{monthlyLimit:null,version:1}),200);
  await run(r,'success');
  assert.equal((await response<typeof usage>(await f.request(f.admin,path+'/usage'),200)).executions,6);
});

test('token scope, project boundaries, malformed values and unknown identifiers on automation endpoints',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/automation/rules';
  async function token(scope:'read'|'project:admin'){
    const secret='trk_'+randomBytes(32).toString('base64url');
    await f.db.transaction(async({client})=>{await insertApiToken(client,f.admin.id,'Сборка',[scope],30,secret);});
    return secret;
  }
  const input={name:'Токен',trigger:{kind:'manual'},steps:[{kind:'comment',body:'Принято'}]};
  const post=(secret:string)=>fetch(f.base+path,{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(input)});
  assert.equal((await post(await token('read'))).status,403);
  const rule=await response<AutomationRule>(await post(await token('project:admin')),201);
  const other=await f.project('EXPO');
  assert.equal((await f.request(f.admin,'/projects/'+other.id+'/automation/rules/'+rule.id)).status,404);
  assert.equal((await f.request(f.admin,path+'/'+randomUUID())).status,404);
  assert.equal((await f.request(f.admin,path+'/мусор')).status,400);
  assert.equal((await f.request(f.admin,path,'POST',{...input,steps:[{kind:'edit',fields:{extensions:{unsafe:'\0'}}}]})).status,400);
  assert.equal((await f.request(f.admin,path+'?cursor=bad')).status,400);
  assert.equal((await f.request(f.admin,'/admin/automation/rules')).status,403);
});
