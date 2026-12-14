import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {test} from 'node:test';
import {Client} from 'pg';
import type {Issue,IssueComment,Page} from '@taskcup/shared';
import {gate,issue,pair,wake,type Instance} from './fixtures/peer-sync-sites';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

const read=(instance:Instance,target:Issue)=>instance.request(instance.member,'/issues/'+target.key)
  .then(result=>response<Issue>(result,200));

async function editAt(instance:Instance,target:Issue,field:'title'|'description',value:string,time:string,id:string) {
  const patch=field==='description'?{description:value,descriptionVersion:(await read(instance,target)).descriptionVersion}:{title:value};
  await response(await instance.request(instance.member,'/issues/'+target.key,'PATCH',patch),200);
  const {rowCount}=await instance.db.pool.query(`
    UPDATE issue_history SET created_at=$3,id=$4 WHERE issue_id=$1 AND field=$2`,
  [target.id,field,time,id]);
  assert.equal(rowCount,1);
}

test('a concurrent trash operation cannot turn a peer comment snapshot into removals',async t=>{
  const instance=await issueFixture(t);
  const target=await issue(instance,'Накладная должна остаться у получателя');
  const body='Склад подтвердил поставку';
  const path='/issues/'+target.key;
  await response(await instance.request(instance.member,path+'/comments','POST',{body}),201);
  const query=Client.prototype.query;
  let trashed=false;
  Client.prototype.query=function(this:Client,...args:unknown[]) {
    const [sql,values]=args as [string | {text?:string;values?:unknown[]},unknown[] | undefined];
    const run=()=>Reflect.apply(query,this,args);
    const statement=typeof sql==='string'?sql:sql?.text;
    const parameters=typeof sql==='string'?values:sql?.values;
    if (!trashed && statement?.includes('c.redaction_withheld AS withheld') && parameters?.includes(target.id)) {
      trashed=true;
      return instance.db.pool.query('UPDATE issues SET deleted_at=clock_timestamp() WHERE id=$1',[target.id]).then(run);
    }
    return run();
  } as typeof query;
  t.after(()=>{Client.prototype.query=query;});

  const commentsPath=path+'/peer-site-sync/comments';
  const snapshot=await response<Page<IssueComment>>(await instance.request(instance.member,commentsPath),200);
  assert.ok(trashed,'trash must race the already-authorized page read');
  assert.deepEqual(snapshot.items.map(comment=>comment.body),[body]);
  const missing=await response(await instance.request(instance.member,commentsPath),404);
  assert.deepEqual(missing,await response(await instance.request(instance.member,'/issues/'+instance.main.key+'-2147483647/peer-site-sync/comments'),404));
});

test('latest on two Taskcup instances preserves the newest edit of each field, including an untouched field',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
  const cluster=process.env.DATABASE_URL;
  const left=await issueFixture(t);
  process.env.DATABASE_URL=cluster;
  const right=await issueFixture(t);
  const a=await issue(left,'Черновик первого склада');
  const b=await issue(right,'Черновик второго склада');
  await left.db.pool.query("UPDATE issues SET created_at='2025-03-01 10:00:00Z' WHERE id=$1",[a.id]);
  await right.db.pool.query("UPDATE issues SET created_at='2025-03-01 10:00:01Z' WHERE id=$1",[b.id]);
  const title='Проверить накладную на первом складе',description='Накладная приложена на втором складе.';
  await editAt(left,a,'title',title,'2025-03-01T10:00:02.000Z','00000000-0000-4000-8000-000000000001');
  await editAt(right,b,'description',description,'2025-03-01T10:00:03.000Z','ffffffff-ffff-4fff-bfff-fffffffffff1');
  await pair(right,left,b,a,'latest');
  for (const result of [await read(left,a),await read(right,b)])
    assert.deepEqual([result.title,result.description],[title,description]);
});

function proxyTo(base:string,hold:(request:IncomingMessage)=>Promise<boolean>,beforeReply:(request:IncomingMessage)=>Promise<void>) {
  const forward=async (request:IncomingMessage,reply:ServerResponse)=>{
    const parts:Buffer[]=[];
    for await (const part of request) parts.push(Buffer.from(part));
    if (!await hold(request)) {
      reply.writeHead(503).end();
      return;
    }
    const upstream=await fetch(new URL(request.url!,base),{
      method:request.method,headers:{
        authorization:request.headers.authorization??'',
        'content-type':request.headers['content-type']??'application/json','x-taskcup-request':'1',
      },...parts.length&&{body:Buffer.concat(parts)},
    });
    const body=Buffer.from(await upstream.arrayBuffer());
    await beforeReply(request);
    reply.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')??'application/json'}).end(body);
  };
  return createServer((request,reply)=>void forward(request,reply).catch(()=>reply.destroy()));
}

for (const outage of [true,false]) test(`newer edits survive a delayed Taskcup patch ${outage?'after an outage':'during a slow delivery'}`,async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
  const cluster=process.env.DATABASE_URL;
  const left=await issueFixture(t);
  process.env.DATABASE_URL=cluster;
  const right=await issueFixture(t);
  const released=gate(),acknowledge=gate();
  let holdNext=false,offline=false,unavailable=false;
  let delayed:IncomingMessage|undefined;
  const proxy=proxyTo(right.base,async request=>{
    if (offline) {
      unavailable=true;
      return false;
    }
    if (holdNext && request.method==='PATCH') {
      holdNext=false;
      delayed=request;
      await released.promise;
      offline=outage;
    }
    return true;
  },async request=>{
    if (!outage && request===delayed) await acknowledge.promise;
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(()=>{released.resolve(); acknowledge.resolve(); proxy.closeAllConnections(); proxy.close();});
  const port=(proxy.address() as {port:number}).port;
  const a=await issue(left,'Поставка на распределительный склад');
  const b=await issue(right,a.title);
  const forward=await pair(left,right,a,b,'taskcup',{syncComments:false},'http://127.0.0.1:'+port);
  const backward=await pair(right,left,b,a,'remote',{syncComments:false});
  const pause=(instance:Instance)=>instance.db.pool.query("UPDATE peer_sites SET sync_backoff_until=now()+interval '1 hour'");
  const resume=async (instance:Instance)=>{
    await instance.db.pool.query('UPDATE peer_sites SET sync_backoff_until=NULL');
    await wake(instance);
  };
  await pause(right);
  const edit=(title:string)=>left.request(left.member,'/issues/'+a.key,'PATCH',{title}).then(result=>response<Issue>(result,200));
  const first='Машина отправлена со склада';
  const latest='Машина прибыла в пункт приёмки';
  holdNext=true;
  await edit(first);
  await wake(left);
  await until(async()=>!holdNext||undefined,'the first PATCH must be in flight',20_000);
  await edit(latest);
  released.resolve();
  await until(async()=> (await read(right,b)).title===first||undefined,'the first PATCH must reach the second Taskcup',20_000);
  if (outage) await until(()=>unavailable||undefined,'the forward direction must observe an outage',20_000);
  const previous=(await backward.read()).lastSyncedAt;
  await resume(right);
  await until(async()=>{
    const state=await backward.read();
    return state.state==='synced' && state.lastSyncedAt!==previous||undefined;
  },'the reciprocal pair must reconcile the two edits',20_000);
  assert.equal((await read(left,a)).title,latest,'a later import must not replace the newer source edit');
  offline=false;
  acknowledge.resolve();
  await resume(left);
  await until(async()=> (await read(right,b)).title===latest||undefined,'both Taskcups must keep the latest edit',20_000);
  assert.equal((await read(left,a)).title,latest);
  await until(async()=> (await forward.read()).state==='synced'||undefined,'the forward pair must settle',20_000);
});

test('reciprocal Taskcup pairs converge after successive local edits',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
  const cluster=process.env.DATABASE_URL;
  const left=await issueFixture(t);
  process.env.DATABASE_URL=cluster;
  const right=await issueFixture(t);
  const a=await issue(left,'Уточнить состав заказа');
  const b=await issue(right,a.title);
  await pair(left,right,a,b,'taskcup',{syncComments:false});
  await pair(right,left,b,a,'remote',{syncComments:false});
  for (let n=1;n<=8;n++)
    await response(await left.request(left.member,'/issues/'+a.key,'PATCH',{title:'Состав заказа, редакция '+n}),200);
  await until(async()=> (await read(right,b)).title==='Состав заказа, редакция 8'||undefined,'the last of eight edits must arrive',20_000);
  await wake(right);
  assert.equal((await read(left,a)).title,'Состав заказа, редакция 8');
});

test('Taskcup peer field imports keep the source revision and reject stale, malformed or unauthorized writes',async t=>{
  const f=await issueFixture(t);
  const target=await issue(f,'Исходный заголовок поставки');
  const path='/issues/'+target.key+'/peer-site-sync';
  await response(await f.request(f.admin,path+'/field-versions?format=cutover&fields=title&observedAt=0000-01-01T00:00:00.000Z'),400);
  const {writeVersion}=await response<{writeVersion:string}>(await f.request(f.admin,path+'/data'),200);
  const revision={id:randomUUID(),updatedAt:Date.parse('2025-03-01T10:00:02.000Z'),submillisecond:427};
  const payload={expectedVersion:writeVersion,fields:{title:'Согласован новый график поставки'},revisions:{title:revision}};
  const token=async (actor:typeof f.member)=> (await response<{secret:string}>(await f.request(actor,'/profile/tokens','POST',
    {name:'Запись из связанного Taskcup',scopes:['read','write']}),201)).secret;
  const write=(secret:string,body:unknown,issuePath=path)=>fetch(f.base+issuePath+'/fields',{method:'PATCH',
    headers:{authorization:'Bearer '+secret,'x-taskcup-request':'1','content-type':'application/json'},body:JSON.stringify(body)});
  const admin=await token(f.admin);
  await response(await write(await token(f.viewer),payload),403);
  await response(await write(admin,{...payload,revisions:{}}),400);
  await response(await write(admin,{...payload,revisions:{title:{...revision,updatedAt:Number.MAX_SAFE_INTEGER}}}),400);
  await response(await write(admin,payload),204);
  assert.equal((await read(f,target)).title,payload.fields.title);
  assert.deepEqual(await response(await f.request(f.member,path+'/field-versions?fields=title&format=revision'),200),{title:revision});
  await response(await write(admin,{...payload,fields:{title:'Устаревший график'}}),409);
  const {rows:[level]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Администраторы',ARRAY['role:admin']) RETURNING id`,[f.main.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[target.id,level!.id]);
  assert.deepEqual(await response(await write(admin,payload),404),
    await response(await write(admin,payload,'/issues/'+f.main.key+'-2000000000/peer-site-sync'),404));
});

test('two reciprocal Taskcup pairs converge by field time, and equal timestamps use the same value order',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
  const cluster=process.env.DATABASE_URL;
  const left=await issueFixture(t);
  process.env.DATABASE_URL=cluster;
  const right=await issueFixture(t);
  const a=await issue(left,'Время доставки неизвестно');
  const b=await issue(right,a.title);
  const forward=await pair(left,right,a,b,'taskcup');
  const backward=await pair(right,left,b,a,'remote');
  for (const instance of [left,right])
    await instance.db.pool.query("UPDATE peer_sites SET sync_backoff_until=now()+interval '1 hour'");
  const title='Окно доставки согласовано';
  const docs=['Документы на втором складе.','Документы у диспетчера.'];
  const hash=(value:string)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const description=[...docs].sort((a,b)=>hash(a)<hash(b)?1:-1)[0]!;
  await editAt(left,a,'title',title,'2025-03-01T10:00:02.000002Z','00000000-0000-4000-8000-000000000002');
  await editAt(right,b,'title','Окно доставки уточняется','2025-03-01T10:00:02.000001Z','ffffffff-ffff-4fff-bfff-fffffffffff2');
  await editAt(left,a,'description',docs[0]!,'2025-03-01T10:00:03.000Z',
    description===docs[0]?'00000000-0000-4000-8000-000000000003':'ffffffff-ffff-4fff-bfff-fffffffffff3');
  await editAt(right,b,'description',docs[1]!,'2025-03-01T10:00:03.000Z',
    description===docs[1]?'00000000-0000-4000-8000-000000000003':'ffffffff-ffff-4fff-bfff-fffffffffff3');
  const previous=await Promise.all([forward.read(),backward.read()]);
  for (const instance of [left,right]) {
    await instance.db.pool.query('UPDATE peer_sites SET sync_backoff_until=NULL');
    await wake(instance);
  }
  await until(async()=>{
    const now=await Promise.all([forward.read(),backward.read()]);
    return now.every((state,i)=>state.state==='synced' && state.lastSyncedAt!==previous[i]!.lastSyncedAt)||undefined;
  },'both reciprocal pairs must finish resolving the concurrent field edits',20_000);
  for (const result of [await read(left,a),await read(right,b)])
    assert.deepEqual([result.title,result.description],[title,description]);
});
