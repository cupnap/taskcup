import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {AccessService} from '../src/core';
import {RuleInterpreter} from '../src/modules/automation/interpreter';
import {AutomationOutgoing} from '../src/modules/automation/outgoing';
import {AutomationEvents} from '../src/modules/automation/triggers';
import {AutomationUsage} from '../src/modules/automation/usage';
import {AutomationWorker} from '../src/modules/automation/worker';
import {issueFixture,response} from './issues-fixture';

type Fixture=Awaited<ReturnType<typeof issueFixture>>;
function routes(f:Fixture){return '/projects/'+f.main.id+'/automation';}
const baseRule={name:'Проверка посылки',trigger:{kind:'manual'},steps:[{kind:'comment',body:'Ожидает проверки'}]};
type Rule={id:string;enabled:boolean;version:number;actorId:string;ownerId:string;folder:string|null;labels:string[]};
async function create(f:Fixture,rule:unknown){return response<Rule>(await f.request(f.admin,routes(f)+'/rules','POST',rule),201);}
async function issue(f:Fixture){
  return response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Сверить поставку – упаковка'}),201);
}
async function manual(f:Fixture,item:{key:string},rule:Rule){
  return response<{id:string}>(await f.request(f.member,'/issues/'+item.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
}
async function run(f:Fixture,id:string){
  return (await f.db.pool.query('SELECT status,steps,code,trace FROM automation_runs WHERE id=$1',[id])).rows[0];
}

test('templates, copies, enable changes and JSON transfers are project-scoped, versioned and import atomically',async t=>{
  const f=await issueFixture(t);
  const path=routes(f);
  const templates=await response<{id:string;rule:unknown}[]>(await f.request(f.admin,path+'/templates'),200);
  assert.ok(templates.length>=3);
  assert.equal((await f.request(f.member,path+'/templates')).status,403);
  assert.equal((await f.request(f.outsider,path+'/templates')).status,404);
  const rule=await create(f,{...baseRule,folder:'Обработка',labels:['Склад']});
  const copy=await response<Rule>(await f.request(f.admin,path+'/rules/'+rule.id+'/copy','POST',{name:'Копия для склада'}),201);
  assert.deepEqual([copy.enabled,copy.ownerId,copy.folder,copy.labels],[false,f.admin.id,'Обработка',['Склад']]);
  assert.notEqual(copy.id,rule.id);
  const patch=async(version:number)=>f.request(f.admin,path+'/rules/'+copy.id+'/enabled','PATCH',{version,enabled:true});
  assert.equal((await response<Rule>(await patch(copy.version),200)).enabled,true);
  assert.equal((await patch(copy.version)).status,409);
  const bundle=await response<{format:string;version:number;rules:Record<string,unknown>[]}>(
    await f.request(f.admin,path+'/rules/'+rule.id+'/export'),200);
  assert.deepEqual([bundle.format,bundle.version],['taskcup-automation',1]);
  for(const field of ['actorId','ownerId','scope','projectId','id','enabled'])assert.equal(Object.hasOwn(bundle.rules[0]!,field),false);
  const before=(await f.db.pool.query('SELECT count(*) FROM automation_rules')).rows[0].count;
  assert.equal((await f.request(f.admin,path+'/rules/import','POST',{...bundle,rules:[...bundle.rules,
    {...bundle.rules[0],trigger:{kind:'scheduled',cron:'91 * * * *'}}]})).status,400);
  assert.equal((await f.db.pool.query('SELECT count(*) FROM automation_rules')).rows[0].count,before);
  const imported=await response<Rule[]>(await f.request(f.admin,path+'/rules/import','POST',{...bundle,
    rules:[...bundle.rules,{...bundle.rules[0],name:'Следующая проверка'}]}),201);
  assert.deepEqual(imported.map(r=>[r.enabled,r.actorId,r.folder,r.labels]),Array(2).fill([false,f.admin.id,'Обработка',['Склад']]));
  const ids=imported.map(r=>r.id);
  assert.deepEqual((await f.db.pool.query(`SELECT payload->'ruleIds' AS ids FROM outbox_events
    WHERE type='automation.rule.changed' AND payload->>'ruleId'=ANY($1)`,[ids])).rows,[{ids}]);
  assert.equal((await f.request(f.admin,path+'/rules/import','POST',{...bundle,rules:[{...bundle.rules[0],actorId:f.outsider.id}]})).status,400);
});

test('revoking automation management while a rule toggle waits prevents the write',async t=>{
  const f=await issueFixture(t);
  const rule=await create(f,baseRule);
  const client=await f.db.pool.connect();
  let pending:Promise<Response>;
  try {
    await client.query('BEGIN');
    await f.app.get(AccessService).lockPermissionChanges(client,'exclusive');
    pending=f.request(f.admin,routes(f)+'/rules/'+rule.id+'/enabled','PATCH',{version:rule.version,enabled:false});
    const deadline=Date.now()+1800;
    let waiting=false;
    while(Date.now()<deadline){
      waiting=!!(await client.query(`SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)).rowCount;
      if (waiting) break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.ok(waiting,'The request should reach the permission lock before rights are revoked');
    await client.query("UPDATE permission_rules SET principals='{}' WHERE action='automation.manage'");
    await client.query('COMMIT');
  } finally {
    if (client.getTransactionStatus()!=='I') await client.query('ROLLBACK');
    client.release();
  }
  assert.equal((await pending).status,403);
  assert.equal((await f.db.pool.query('SELECT enabled FROM automation_rules WHERE id=$1',[rule.id])).rows[0]!.enabled,true);
});

test('incoming webhook rotates its write-only secret, deduplicates retries, and queues visible payload work items only',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const item=await issue(f);
  const rule=await create(f,{...baseRule,trigger:{kind:'webhook',target:'payload'},
    steps:[{kind:'comment',body:'Склад {{webhookData."warehouse.code"}}: {{webhookData.message}}'}]});
  const spec=await response<{paths:Record<string,{post:{parameters:{name:string;in:string;required:boolean}[]}}>}>(await fetch(f.base+'/openapi.json'),200);
  const headers=spec.paths['/automation/webhook/{ruleId}']!.post.parameters.filter(parameter=>parameter.in==='header');
  assert.equal(headers.find(header=>header.name==='X-Automation-Webhook-Token')?.required,true);
  assert.equal(headers.find(header=>header.name==='Idempotency-Key')?.required,false);
  const path=routes(f)+'/rules/'+rule.id;
  const webhook='/automation/webhook/';
  const old=randomUUID(), active=randomUUID();
  const update=(secret:string)=>f.request(f.admin,path+'/webhook-secret','POST',{secret});
  const call=(id:string,secret:string,body:unknown,event?:string)=>fetch(f.base+webhook+id,{method:'POST',
    headers:{'content-type':'application/json','X-Automation-Webhook-Token':secret,...(event?{'Idempotency-Key':event}:{})},
    body:JSON.stringify(body)});
  assert.equal((await update('short')).status,400);
  await response(await update(old),204);
  assert.equal((await f.request(f.member,path+'/webhook-secret','POST',{secret:active})).status,403);
  await response(await update(active),204);
  assert.doesNotMatch(await (await f.request(f.admin,path)).text(),new RegExp(active));
  const body={issues:[item.key],message:'Груз поступил','warehouse.code':'Север'};
  for(const [id,secret] of [[rule.id,old],[randomUUID(),active]])
    assert.equal((await call(id!,secret!,body)).status,404);
  assert.equal((await call(rule.id,active,{issues:'это не список'})).status,400);
  const elsewhere=await f.project('OTHER',f.outsider);
  const concealed=await response<{key:string}>(await f.request(f.outsider,'/projects/'+elsewhere.id+'/issues','POST',{title:'Скрытая поставка'}),201);
  for(const key of [concealed.key,'SHIP-999999'])
    assert.equal((await call(rule.id,active,{issues:[key]})).status,404);
  const key=randomUUID();
  await response(await call(rule.id,active,body,key),202);
  await response(await call(rule.id,active,body,key),202);
  const {rows}=await f.db.pool.query<{id:string}>('SELECT id FROM automation_runs WHERE rule_id=$1',[rule.id]);
  assert.equal(rows.length,1);
  await worker.tick();
  assert.equal((await run(f,rows[0]!.id)).status,'success');
  const comments=(await f.db.pool.query('SELECT body FROM issue_comments WHERE issue_id=$1',[item.id])).rows;
  assert.deepEqual(comments,[{body:'Склад Север: Груз поступил'}]);
});

test('smart list, variables, lookup tables and delayed continuation preserve branch progress and stop after a rule change',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const item=await issue(f);
  const rule=await create(f,{...baseRule,steps:[
    {kind:'variable',name:'shipment',value:'Груз'},
    {kind:'lookupTable',name:'routes',entries:{one:'Балканы',two:'Европа'}},
    {kind:'forEach',variable:'destination',expression:'{{"[\\"one\\",\\"two\\"]".jsonStringToObject}}'},
    {kind:'comment',parent:2,body:'{{shipment}}: {{routes.get(destination)}}'},
    {kind:'delay',parent:2,seconds:60},
    {kind:'log',parent:2,message:'Отправлен {{destination}}'},
  ]});
  const {id}=await manual(f,item,rule);
  const counts=async()=>Number((await f.db.pool.query('SELECT count(*) FROM issue_comments WHERE issue_id=$1',[item.id])).rows[0].count);
  const wake=()=>f.db.pool.query('UPDATE automation_runs SET ready_at=now() WHERE id=$1',[id]);
  await worker.tick();
  assert.equal((await run(f,id)).status,'queued');
  assert.equal(await counts(),1);
  await wake();
  const restarted=new AutomationWorker(f.db,f.app.get(AccessService),f.app.get(RuleInterpreter),
    f.app.get(AutomationEvents),f.app.get(AutomationUsage),f.app.get(AutomationOutgoing));
  await restarted.tick();
  assert.equal((await run(f,id)).status,'queued');
  const {rows}=await f.db.pool.query('SELECT body FROM issue_comments WHERE issue_id=$1 ORDER BY created_at',[item.id]);
  assert.deepEqual(rows.map(row=>row.body),['Груз: Балканы','Груз: Европа']);
  await response(await f.request(f.admin,routes(f)+'/rules/'+rule.id+'/enabled','PATCH',{version:rule.version,enabled:false}),200);
  await wake();
  await worker.tick();
  assert.equal((await run(f,id)).code,'RULE_CHANGED');
  assert.equal(await counts(),2);
});

test('disabling a manual requester during delay invalidates the saved execution before further writes',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const item=await issue(f);
  const rule=await create(f,{...baseRule,steps:[
    {kind:'comment',body:'Первоначальная проверка'},
    {kind:'delay',seconds:60},
    {kind:'comment',body:'Завершено'},
  ]});
  const {id}=await manual(f,item,rule);
  await worker.tick();
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  await f.db.pool.query('UPDATE automation_runs SET ready_at=now() WHERE id=$1',[id]);
  await worker.tick();
  assert.deepEqual(await run(f,id).then(row=>[row.status,row.code]),['skipped','SOURCE_UNAVAILABLE']);
  assert.deepEqual((await f.db.pool.query('SELECT body FROM issue_comments WHERE issue_id=$1',[item.id])).rows,
    [{body:'Первоначальная проверка'}]);
});

test('related work item lookup and entity properties use authorized issue services and reject malformed expressions',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const item=await issue(f);
  const linked=await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Сверены пломбы'}),201);
  await response(await f.request(f.admin,'/issues/'+item.key+'/links','POST',{type:'relates',targetKey:linked.key}),201);
  const steps=[
    {kind:'condition',condition:{kind:'related',relation:'linked',operator:'matchesAll',query:'summary = "Сверены пломбы"'}},
    {kind:'condition',condition:{kind:'attachments',resource:'attachments',present:false}},
    {kind:'lookupIssues',query:'summary = "Сверены пломбы"'},
    {kind:'reFetch'},
    {kind:'property',key:'delivery-check',value:'{{lookupIssues.first.key}}'},
    {kind:'comment',body:'{{issue.key}}: проверено'},
  ];
  const rule=await create(f,{...baseRule,steps});
  const {id}=await manual(f,item,rule);
  await worker.tick();
  assert.equal((await run(f,id)).status,'success');
  const value=await response<{value:string}>(await f.request(f.admin,'/issues/'+item.key+'/properties/delivery-check'),200);
  assert.equal(value.value,linked.key);
  assert.equal((await f.request(f.admin,routes(f)+'/rules','POST',{...baseRule,steps:[
    {kind:'if',condition:{kind:'smart',operator:'matches',left:'{{issue.summary}}',right:'(a+)+$'}},
  ]})).status,400);
  assert.equal((await f.request(f.admin,routes(f)+'/rules','POST',{...baseRule,steps:[
    {kind:'comment',body:'{{issue.summary.match("(a+)+$")}}'},
  ]})).status,400);
});

async function settledRuns(f:Fixture,rule:Rule,count:number){
  const deadline=Date.now()+8000;
  let result:{status:string;trace:{message?:string}[]}[]=[];
  while(Date.now()<deadline){
    result=(await f.db.pool.query('SELECT status,trace FROM automation_runs WHERE rule_id=$1 ORDER BY created_at,id',[rule.id])).rows;
    if(result.length===count && result.every(row=>row.status!=='queued'))return result;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.fail(JSON.stringify({expected:count,result}));
}

test('release and sprint lifecycle triggers distinguish creating, editing, releasing and board filtering',async t=>{
  const f=await issueFixture(t);
  const {rows:[board]}=await f.db.pool.query<{id:string}>('SELECT id FROM boards WHERE project_id=$1',[f.main.id]);
  const make=(name:string,event:string,message:string,filter:Record<string,unknown>={})=>create(f,{
    name,trigger:{kind:'events',events:[event],...filter},steps:[{kind:'log',message}],
  });
  const created=await make('Создание версии','releases.version.created','{{version.name}} / {{version.operation}}');
  const updated=await make('Правка версии','releases.version.updated','{{version.operation}}');
  const released=await make('Выпуск версии','releases.version.released','{{version.released}}',{namePattern:'^Поставка'});
  const sprintCreated=await make('Создание спринта','sprint.created','{{sprint.name}}',{boardId:board!.id,namePattern:'^Приёмка'});
  const sprintStarted=await make('Старт спринта','sprint.started','{{sprint.id}}',{boardId:board!.id});
  const sprintDone=await make('Финиш спринта','sprint.completed','{{sprint.id}}',{boardId:board!.id});
  assert.equal((await f.request(f.admin,routes(f)+'/rules','POST',{...baseRule,trigger:{kind:'events',events:['sprint.created'],namePattern:'(x+)+$'}})).status,400);
  assert.equal((await f.request(f.admin,routes(f)+'/rules','POST',{...baseRule,trigger:{kind:'events',events:['sprint.created'],boardId:randomUUID()}})).status,404);
  const versions='/projects/'+f.main.id+'/versions';
  const ver=await response<{id:string}>(await f.request(f.admin,versions,'POST',{name:'Поставка весны'}),201);
  assert.equal((await settledRuns(f,created,1))[0]!.trace[0]!.message,'Поставка весны / create');
  await response(await f.request(f.admin,versions+'/'+ver.id,'PATCH',{description:'Проверено на складе'}),200);
  await response(await f.request(f.admin,versions+'/'+ver.id+'/release','POST',{}),200);
  assert.equal((await settledRuns(f,released,1))[0]!.trace[0]!.message,'true');
  assert.deepEqual((await settledRuns(f,updated,3)).map(row=>row.trace[0]!.message),['create','update','release']);
  const sprints='/boards/'+board!.id+'/sprints';
  const sprint=await response<{id:string}>(await f.request(f.member,sprints,'POST',{name:'Приёмка терминалов'}),201);
  await response(await f.request(f.member,sprints,'POST',{name:'Оформление витрин'}),201);
  await response(await f.request(f.member,sprints+'/'+sprint.id+'/start','POST'),200);
  await response(await f.request(f.member,sprints+'/'+sprint.id+'/complete','POST',{nextSprintId:null}),200);
  for(const [rule,message] of [[sprintCreated,'Приёмка терминалов'],[sprintStarted,sprint.id],[sprintDone,sprint.id]] as const)
    assert.equal((await settledRuns(f,rule,1))[0]!.trace[0]!.message,message);
});

test('worklog and space creation events expose allowed data to template expressions and ignore private worklogs',async t=>{
  const f=await issueFixture(t);
  const item=await issue(f);
  const log=await create(f,{name:'Учёт работы',trigger:{kind:'events',events:['worklog.created']},
    steps:[{kind:'comment',body:'{{worklog.timeSpentSeconds}} секунд учтено'}]});
  const worklogRoute='/issues/'+item.key+'/worklogs';
  await response(await f.request(f.member,worklogRoute,'POST',{seconds:1800,startedAt:'2026-10-20T08:00:00Z',comment:'Сверка с описью'}),201);
  await settledRuns(f,log,1);
  await response(await f.request(f.member,worklogRoute,'POST',{
    seconds:600,startedAt:'2026-10-20T08:00:00Z',comment:'Закрытый журнал',visibility:{kind:'role',id:'member'},
  }),201);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const space=await response<Rule>(await f.request(f.admin,'/admin/automation/rules','POST',{
    name:'Старт проекта',trigger:{kind:'events',events:['project.created']},steps:[{kind:'create',subtask:false,
      fields:{title:'Подготовить {{project.name}}'}}],
  }),201);
  const project=await response<{id:string}>(await f.request(f.admin,'/projects','POST',{key:'WARE',name:'Новый склад'}),201);
  await settledRuns(f,space,1);
  assert.deepEqual((await f.db.pool.query('SELECT title FROM issues WHERE project_id=$1',[project.id])).rows,
    [{title:'Подготовить Новый склад'}]);
  assert.deepEqual((await f.db.pool.query('SELECT body FROM issue_comments WHERE issue_id=$1',[item.id])).rows,
    [{body:'1800 секунд учтено'}]);
  assert.equal((await f.db.pool.query('SELECT id FROM automation_runs WHERE rule_id=$1',[log.id])).rowCount,1);
});

test('restricted worklog changes execute for both admitted principals and stay out of other managers’ journals',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query(`UPDATE permission_rules SET principals=array_append(principals,'role:member') WHERE action='automation.manage'`);
  const path=routes(f);
  const rule=await response<Rule>(await f.request(f.member,path+'/rules','POST',{
    name:'Учёт времени команды',trigger:{kind:'events',events:['worklog.created','worklog.updated','worklog.deleted']},
    steps:[{kind:'log',message:'Запись {{worklog.id}}'}],
  }),201);
  const item=await issue(f);
  const worklogs='/issues/'+item.key+'/worklogs';
  const worklog=await response<{id:string}>(await f.request(f.member,worklogs,'POST',{
    seconds:1800,startedAt:'2026-10-20T08:00:00Z',comment:'Проверка погрузки',visibility:{kind:'role',id:'member'},
  }),201);
  await settledRuns(f,rule,1);
  await response(await f.request(f.member,worklogs+'/'+worklog.id,'PATCH',{seconds:2100}),200);
  await settledRuns(f,rule,2);
  await response(await f.request(f.member,worklogs+'/'+worklog.id,'DELETE'),204);
  await settledRuns(f,rule,3);
  const journal=path+'/rules/'+rule.id+'/runs';
  const allowed=await response<{items:{trace:{message?:string}[]}[]}>(await f.request(f.member,journal),200);
  assert.deepEqual(allowed.items.map(r=>r.trace[0]?.message),Array(3).fill('Запись '+worklog.id));
  assert.deepEqual((await response<{items:unknown[]}>(await f.request(f.admin,journal),200)).items,[]);
  assert.equal((await f.request(f.outsider,journal)).status,404);
});
