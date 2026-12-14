import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import test,{type TestContext} from 'node:test';
import type {AutomationRule,AutomationStep,Issue,IssueOptions} from '@taskcup/shared';
import {AutomationWorker} from '../src/modules/automation/worker';
import {issueFixture,response} from './issues-fixture';
import {until} from './fixtures/webhooks';

async function fixture(t:TestContext) {
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const issue=async(title:string)=>response<Issue>(await f.request(f.admin,f.list,'POST',{title}),201);
  const start=async(item:Issue,steps:AutomationStep[],requester=f.admin)=>{
    const rule=await response<AutomationRule>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',{
      name:'Проверка автоматизации',trigger:{kind:'manual'},steps,
    }),201);
    return (await response<{id:string}>(await f.request(requester,'/issues/'+item.key+'/automation/rules/'+rule.id+'/run','POST',{}),202)).id;
  };
  const status=async(id:string)=>(await f.db.pool.query<{status:string;code:string|null}>(
    'SELECT status,code FROM automation_runs WHERE id=$1',[id])).rows[0]!;
  const deleted=async(item:Issue)=>(await f.db.pool.query<{deleted:boolean}>(
    'SELECT deleted_at IS NOT NULL AS deleted FROM issues WHERE id=$1',[item.id])).rows[0]!.deleted;
  const link=async(item:Issue,target:Issue)=>response(await f.request(f.admin,'/issues/'+item.key+'/links','POST',
    {type:'relates',targetKey:target.key}),201);
  const wake=async(id:string)=>f.db.pool.query('UPDATE automation_runs SET ready_at=now() WHERE id=$1',[id]);
  return {...f,worker,issue,start,status,deleted,link,wake};
}

async function receiver(t:TestContext) {
  const previous=process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST='127.0.0.1';
  const bodies:string[]=[];
  const server=createServer((req,res)=>{
    let body='';
    req.setEncoding('utf8');
    req.on('data',chunk=>{body+=String(chunk);});
    req.on('end',()=>{bodies.push(body);res.writeHead(200,{'content-type':'application/json'}).end('{}');});
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{
    if (previous===undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST=previous;
    server.closeAllConnections();
    return new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address=server.address();
  assert.ok(address && typeof address==='object');
  return {bodies,url:'http://127.0.0.1:'+address.port};
}

const deletion:AutomationStep={kind:'extension',name:'automation.delete-issue',config:{}};
const delay:AutomationStep={kind:'delay',seconds:60};
const request=(url:string,body:string):AutomationStep=>({kind:'extension',name:'automation.request',config:{method:'POST',url,body}});

test('Re-fetch refreshes triggerIssue after an edit with an already cached title',async t=>{
  const f=await fixture(t);
  const item=await f.issue('Старая спецификация');
  const id=await f.start(item,[
    {kind:'log',message:'До: {{triggerIssue.summary}}'},
    {kind:'edit',fields:{title:'Уточнённая спецификация'}},
    {kind:'reFetch'},
    {kind:'comment',body:'После: {{triggerIssue.summary}} / {{issue.summary}}'},
  ]);
  await f.worker.tick();
  assert.equal((await f.status(id)).status,'success');
  const {rows}=await f.db.pool.query('SELECT body FROM issue_comments WHERE issue_id=$1',[item.id]);
  assert.deepEqual(rows,[{body:'После: Уточнённая спецификация / Уточнённая спецификация'}]);
});

test('own trigger deletion survives a delay and sends the tracked webhook once',async t=>{
  const f=await fixture(t);
  const sink=await receiver(t);
  const item=await f.issue('Отменённая поставка');
  const id=await f.start(item,[
    {kind:'create',subtask:true,fields:{title:'Вложенная накладная'}},
    {kind:'variable',name:'childKey',value:'{{createdIssue.key}}'},
    deletion,delay,request(sink.url,'Отменено {{triggerIssue.key}} вместе с {{childKey}}'),
  ]);
  await f.worker.tick();
  assert.equal(await f.deleted(item),true);
  const {rows:[child]}=await f.db.pool.query<{key:string}>(`SELECT p.key||'-'||c.number AS key FROM issues c
    JOIN projects p ON p.id=c.project_id WHERE c.trash_root=$1 AND c.id<>$1 AND c.deleted_at IS NOT NULL`,[item.id]);
  assert.ok(child,'the subtask should share the parent deletion');
  assert.equal((await f.status(id)).status,'queued');
  await f.wake(id);
  await f.worker.tick();
  await until(async()=>(await f.db.pool.query("SELECT FROM automation_outgoing_jobs WHERE run_id=$1 AND state IN ('success','failed')",[id])).rowCount||undefined,
    'HTTP action was not delivered');
  await f.worker.tick();
  assert.deepEqual(await f.status(id),{status:'success',code:null});
  assert.deepEqual(sink.bodies,['Отменено '+item.key+' вместе с '+child.key]);
});

test('a deleted branch item does not cancel HTTP, but an independently deleted dependency still does',async t=>{
  const f=await fixture(t);
  const sink=await receiver(t);
  const parent=await f.issue('Транспортный заказ');
  const own=await f.issue('Отменённая накладная');
  await f.link(parent,own);
  const id=await f.start(parent,[
    {kind:'branch',relation:'linked'},{...deletion,parent:0},request(sink.url,'Заказ {{issue.key}}'),
  ]);
  await f.worker.tick();
  assert.equal(await f.deleted(own),true);
  await until(async()=>(await f.db.pool.query("SELECT FROM automation_outgoing_jobs WHERE run_id=$1 AND state IN ('success','failed')",[id])).rowCount||undefined,
    'HTTP action was not delivered');
  await f.worker.tick();
  assert.deepEqual(await f.status(id),{status:'success',code:null});

  const external=await f.issue('Удалена отдельным запросом');
  await f.link(parent,external);
  const blocked=await f.start(parent,[
    {kind:'branch',relation:'linked'},{kind:'log',parent:0,message:'Связанная запись'},delay,
    request(sink.url,'Не отправлять {{issue.key}}'),
  ]);
  await f.worker.tick();
  await response(await f.request(f.admin,'/issues/'+external.key,'DELETE'),204);
  await f.wake(blocked);
  await f.worker.tick();
  assert.deepEqual(await f.status(blocked),{status:'failed',code:'NOT_FOUND'});
  assert.deepEqual(sink.bodies,['Заказ '+parent.key]);
});

test('cascade deletion skips the pending subtask branch and delivers the parent confirmation',async t=>{
  const f=await fixture(t);
  const sink=await receiver(t);
  const item=await f.issue('Сверка заказов склада');
  const parent=await f.issue('Лишняя накладная');
  const options=await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const subtask=options.types.find(type=>type.subtask)!;
  const child=await response<Issue>(await f.request(f.admin,f.list,'POST',{
    typeId:subtask.id,parentId:parent.id,title:'Проверить маркировку',
  }),201);
  const id=await f.start(item,[
    {kind:'branch',relation:'tql',query:`key IN ("${parent.key}", "${child.key}") ORDER BY key ASC`},
    {...deletion,parent:0},
    request(sink.url,'Накладная удалена, сверка {{issue.key}}'),
  ]);
  await f.worker.tick();
  assert.equal(await f.deleted(parent),true);
  assert.equal(await f.deleted(child),true);
  await until(async()=>(await f.db.pool.query("SELECT FROM automation_outgoing_jobs WHERE run_id=$1 AND state IN ('success','failed')",[id])).rowCount||undefined,
    'Cascade confirmation was not delivered');
  await f.worker.tick();
  assert.deepEqual(await f.status(id),{status:'success',code:null});
  assert.deepEqual(sink.bodies,['Накладная удалена, сверка '+item.key]);
});

test('own deletion leaves manual requester revalidation in force after delay',async t=>{
  const f=await fixture(t);
  const sink=await receiver(t);
  const item=await f.issue('Отложенная проверка доступа');
  const id=await f.start(item,[deletion,delay,request(sink.url,'Данные {{triggerIssue.key}}')],f.member);
  await f.worker.tick();
  assert.equal(await f.deleted(item),true);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  await f.wake(id);
  await f.worker.tick();
  assert.deepEqual(await f.status(id),{status:'skipped',code:'SOURCE_UNAVAILABLE'});
  assert.deepEqual(sink.bodies,[]);
});

test('an issue-created rule can delete its trigger and continue after the source becomes inactive',async t=>{
  const f=await fixture(t);
  const sink=await receiver(t);
  const rule=await response<AutomationRule>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',{
    name:'Закрыть дубли автоматически',trigger:{kind:'events',events:['issue.created']},
    steps:[deletion,request(sink.url,'Дубликат {{triggerIssue.key}}')],
  }),201);
  const item=await f.issue('Дублирующий заказ');
  const {id}=await until(async()=>(await f.db.pool.query<{id:string}>(
    'SELECT id FROM automation_runs WHERE rule_id=$1 AND issue_id=$2',[rule.id,item.id])).rows[0],'event trigger did not queue');
  await f.worker.tick();
  assert.equal(await f.deleted(item),true);
  await until(async()=>(await f.db.pool.query("SELECT FROM automation_outgoing_jobs WHERE run_id=$1 AND state IN ('success','failed')",[id])).rowCount||undefined,
    'event delivery did not settle');
  await f.worker.tick();
  assert.deepEqual(await f.status(id),{status:'success',code:null});
  assert.deepEqual(sink.bodies,['Дубликат '+item.key]);
});

test('related all and none evaluate TQL across the whole set of visible linked work items',async t=>{
  const f=await fixture(t);
  const parent=await f.issue('Проверка накладных');
  await f.link(parent,await f.issue('Пломба целая'));
  await f.link(parent,await f.issue('Пломба проверена повторно'));
  const cases=[
    {operator:'all',query:'summary ~ "Пломба"',expected:'success'},
    {operator:'all',query:'summary = "Пломба целая"',expected:'skipped'},
    {operator:'none',query:'summary = "Повреждённая пломба"',expected:'success'},
    {operator:'none',query:'summary = "Пломба целая"',expected:'skipped'},
  ] as const;
  const actual=[];
  for (const {operator,query} of cases) {
    const id=await f.start(parent,[{kind:'condition',condition:{kind:'related',relation:'linked',operator,query}},
      {kind:'log',message:'Условие выполнено'}]);
    await f.worker.tick();
    actual.push((await f.status(id)).status);
  }
  assert.deepEqual(actual,cases.map(({expected})=>expected));
});
