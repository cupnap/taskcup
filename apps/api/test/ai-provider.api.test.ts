import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as pause} from 'node:timers/promises';
import type {AiJob,AiSettings,AiSettingsInput} from '@taskcup/shared';
import {EventBus} from '../src/core';
import {AiJobs} from '../src/modules/ai/jobs';
import {AiProvider} from '../src/modules/ai/provider';
import {AiWorker} from '../src/modules/ai/worker';
import {issueFixture,response} from './issues-fixture';

const term='Согласование защищённого контура и повторная доставка уведомлений';
const definition={feature:'definition',term,language:'ru'};
const providerKey='test-taskcup-provider-secret';
const base='http://ai-fixture:8058';
type Fixture=Awaited<ReturnType<typeof issueFixture>>;
type Call={path:string;body:Record<string,unknown>;receivedAt:number;authenticated:boolean;anthropic:boolean};

async function waitFor<T>(read:()=>Promise<T|undefined>,message:string,timeout=18000) {
  const deadline=performance.now()+timeout;
  do {
    const result=await read();
    if (result!==undefined) return result;
    await pause(60);
  } while (performance.now()<deadline);
  assert.fail(message);
}

function calls(id:string) { return fetch(base+'/'+id+'/calls').then(r=>response<Call[]>(r,200)); }
function poll(f:Fixture,id:string,timeout?:number) {
  return waitFor(async ()=>{
    const job=await response<AiJob>(await f.request(f.member,'/ai/jobs/'+id),200);
    if (job.status==='failed'||job.status==='succeeded') return job;
  },'AI job did not finish',timeout);
}

async function promote(f:Fixture) {
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
}

function settings(id:string,provider:NonNullable<AiSettings['provider']>='openai',version=1):AiSettingsInput {
  return {version,enabled:true,features:['definition'],monthlyUserCredits:10,monthlySiteCredits:30,
    provider,endpoint:base+'/'+id+(provider==='ollama'?'':'/v1'),model:'taskcup-fixture',embeddingModel:null,apiKey:providerKey};
}
async function configure(f:Fixture,config:AiSettingsInput) {
  return response<AiSettings>(await f.request(f.admin,'/admin/ai','PUT',config),200);
}

async function start(f:Fixture) {
  return response<AiJob>(await f.request(f.member,'/ai/jobs','POST',definition),202);
}

async function credits(f:Fixture) {
  const {user}=await response<{user:{credits:number}}>(await f.request(f.member,'/ai/usage'),200);
  const {site}=await response<{site:{credits:number}}>(await f.request(f.admin,'/admin/ai/usage'),200);
  return [user.credits,site.credits];
}

test('quota edits preserve running and completed answers, and completed answers survive a model change',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  const id='slow-'+randomUUID();
  const config=settings(id);
  await configure(f,config);
  const completed=await poll(f,(await start(f)).id);
  assert.equal(completed.status,'succeeded');
  const pending=await start(f);
  await waitFor(async ()=>(await calls(id)).length===2 ? true : undefined,'Second request did not dispatch');
  await configure(f,{...config,version:2,monthlyUserCredits:60,apiKey:undefined});
  assert.equal((await poll(f,pending.id)).status,'succeeded');
  assert.deepEqual(await poll(f,completed.id),completed);
  await configure(f,{...config,version:3,monthlyUserCredits:60,model:'new-model',apiKey:undefined});
  assert.deepEqual(await poll(f,completed.id),completed);
  assert.deepEqual(await credits(f),[2,2]);
});

test('A provider change before dispatch refunds the reservation without calling either destination',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AiWorker).onModuleDestroy();
  await promote(f);
  const before=randomUUID(),after=randomUUID();
  await configure(f,settings(before));
  const queued=await start(f);
  await configure(f,settings(after,'openai',2));
  const jobs=f.app.get(AiJobs);
  await jobs.activate(queued.id);
  const restarted=new AiWorker(jobs,f.app.get(AiProvider),f.app.get(EventBus));
  t.after(()=>restarted.onModuleDestroy());
  restarted.onApplicationBootstrap();
  assert.equal((await poll(f,queued.id)).error,'AI_DISABLED');
  assert.deepEqual(await credits(f),[0,0]);
  assert.deepEqual([await calls(before),await calls(after)],[[],[]]);
});

test('unreachable provider exhausts retries and returns both credits',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  await configure(f,{...settings(randomUUID()),endpoint:'http://ai-fixture:1/v1'});
  const queued=await start(f);
  assert.equal((await poll(f,queued.id,50000)).error,'AI_PROVIDER_UNAVAILABLE');
  assert.deepEqual(await credits(f),[0,0]);
  const {rows:[job]}=await f.db.pool.query<{attempts:number}>('SELECT attempts FROM ai_jobs WHERE id=$1',[queued.id]);
  assert.equal(job?.attempts,4);
});

test('Shutdown refunds and requeues a sending job and the next worker charges only for completion',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  const scenario='fair-'+randomUUID();
  await configure(f,settings(scenario));
  const queued=await start(f);
  await waitFor(async ()=>(await calls(scenario)).length===1 ? true : undefined,'Provider request did not dispatch');
  await f.app.get(AiWorker).onModuleDestroy();
  const stopped=await response<AiJob>(await f.request(f.member,'/ai/jobs/'+queued.id),200);
  assert.equal(stopped.status,'queued');
  assert.deepEqual(await credits(f),[0,0]);
  const restarted=new AiWorker(f.app.get(AiJobs),f.app.get(AiProvider),f.app.get(EventBus));
  t.after(()=>restarted.onModuleDestroy());
  restarted.onApplicationBootstrap();
  assert.equal((await poll(f,queued.id)).status,'succeeded');
  assert.equal((await calls(scenario)).length,2);
  assert.deepEqual(await credits(f),[1,1]);
});

test('provider envelopes, roles and token meters follow OpenAI chat, Claude Messages and Ollama chat API documentation',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  const adapters=[
    {provider:'openai',path:'v1/chat/completions',input:40,output:9,doc:'https://developers.openai.com/api/reference/resources/chat'},
    {provider:'anthropic',path:'v1/messages',input:42,output:11,doc:'https://platform.claude.com/docs/en/build-with-claude/working-with-messages'},
    {provider:'ollama',path:'api/chat',input:41,output:10,doc:'https://docs.ollama.com/api/chat'},
  ] as const;
  let version=1;
  let inputTokens=0;
  let outputTokens=0;
  for (const entry of adapters) await t.test(entry.doc,async ()=>{
    const id=randomUUID();
    version=(await configure(f,settings(id,entry.provider,version))).version;
    const queued=await start(f);
    assert.equal(queued.output,null);
    const completed=await poll(f,queued.id);
    assert.equal(completed.status,'succeeded');
    assert.deepEqual(completed.output,{feature:'definition',text:'Согласованный черновик. Проверьте детали перед сохранением.'});
    const sent=await calls(id);
    assert.equal(sent.length,1);
    assert.equal(sent[0]!.path,entry.path);
    assert.equal(sent[0]!.body.model,'taskcup-fixture');
    assert.equal(sent[0]!.authenticated,entry.provider!=='anthropic');
    assert.equal(sent[0]!.anthropic,entry.provider==='anthropic');
    const messages=sent[0]!.body.messages as {role:string;content:string}[];
    assert.deepEqual(JSON.parse(messages.find(message=>message.role==='user')!.content),{language:'ru',source:{term}});
    assert.ok(!JSON.stringify(sent[0]!.body).includes(providerKey));
    inputTokens+=entry.input;
    outputTokens+=entry.output;
  });
  const usage=await response<{user:{credits:number;inputTokens:number;outputTokens:number}}>(await f.request(f.member,'/ai/usage'),200);
  assert.deepEqual(usage.user,{credits:3,inputTokens,outputTokens,limit:10});
  const adminUsage=await response<{site:{credits:number;limit:number}}>(await f.request(f.admin,'/admin/ai/usage'),200);
  assert.equal(adminUsage.site.credits,3);
  assert.equal(adminUsage.site.limit,30);
  assert.ok(!(await f.db.pool.query("SELECT FROM outbox_events WHERE type LIKE 'ai.%' AND payload::text LIKE $1",['%'+term+'%'])).rowCount);
});

test('transient provider failure respects Retry-After, reserves one credit and never returns the upstream diagnostic',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  const id='retry-'+randomUUID();
  await configure(f,settings(id));
  const queued=await start(f);
  assert.equal((await poll(f,queued.id)).status,'succeeded');
  const sent=await calls(id);
  assert.equal(sent.length,2);
  assert.ok(sent[1]!.receivedAt-sent[0]!.receivedAt>=2950,'Provider retried before Retry-After');
  const usage=await response<{user:{credits:number;inputTokens:number}}>(await f.request(f.member,'/ai/usage'),200);
  assert.equal(usage.user.credits,1);
  assert.equal(usage.user.inputTokens,40);
});

test('malformed, secret-echoing and redirecting providers fail with stable public errors',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  let version=1;
  for (const [prefix,error] of [['invalid','AI_INVALID_RESULT'],['echo','AI_INVALID_RESULT'],['redirect','AI_PROVIDER_UNAVAILABLE']]) {
    const id=prefix+'-'+randomUUID();
    version=(await configure(f,settings(id,'openai',version))).version;
    const completed=await poll(f,(await start(f)).id);
    assert.equal(completed.status,'failed');
    assert.equal(completed.output,null);
    assert.equal(completed.error,error);
    assert.equal((await calls(id)).length,1);
    assert.ok(!JSON.stringify(completed).includes(providerKey));
  }
});

for (const [provider,inputTokens,outputTokens] of [['openai',40,9],['anthropic',42,9],['ollama',41,10]] as const) {
  test(`${provider} charges an empty response, refusal and foreign HTTP 200 envelope, but refunds HTTP errors`,async t=>{
    const f=await issueFixture(t);
    await promote(f);
    let version=1;
    for (const [mode,code,charged] of [
      ['empty','AI_INVALID_RESULT',1],['refusal','AI_INVALID_RESULT',1],
      ['foreign','AI_INVALID_RESULT',1],['http-error','AI_PROVIDER_UNAVAILABLE',0],
    ] as const) {
      const id='meter-'+mode+'-'+randomUUID();
      version=(await configure(f,settings(id,provider,version))).version;
      const job=await start(f);
      assert.equal((await poll(f,job.id)).error,code);
      assert.equal((await calls(id)).length,1);
      const result=await f.db.pool.query(`SELECT cardinality(provider_receipts) AS receipts FROM ai_jobs WHERE id=$1`,[job.id]);
      assert.equal(result.rows[0]?.receipts,charged,mode);
    }
    const usage=await response<{user:{credits:number;inputTokens:number;outputTokens:number}}>(await f.request(f.member,'/ai/usage'),200);
    assert.deepEqual(usage.user,{credits:3,inputTokens:2*inputTokens,outputTokens:2*outputTokens,limit:10});
    assert.deepEqual(await credits(f),[3,3]);
  });
}

test('A provider deadline refunds both budgets and stops the entire job after two dispatches', {timeout:70_000},async t=>{
  const timeout=process.env.OUTBOUND_TIMEOUT_MS;
  process.env.OUTBOUND_TIMEOUT_MS='900';
  t.after(()=>{
    if (timeout===undefined) delete process.env.OUTBOUND_TIMEOUT_MS;
    else process.env.OUTBOUND_TIMEOUT_MS=timeout;
  });
  const f=await issueFixture(t);
  await promote(f);
  let version=1;
  for (const provider of ['openai','anthropic','ollama'] as const) await t.test(provider,async()=>{
    const id='meter-timeout-'+randomUUID();
    version=(await configure(f,settings(id,provider,version))).version;
    assert.equal((await poll(f,(await start(f)).id)).error,'AI_PROVIDER_UNAVAILABLE');
    assert.deepEqual(await credits(f),[0,0]);
    assert.equal((await calls(id)).length,2);
  });
});

test('disabling AI while a completion is in flight prevents publishing the result',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  const id='slow-'+randomUUID();
  const cfg=settings(id);
  await configure(f,cfg);
  const queued=await start(f);
  await waitFor(async ()=>(await calls(id)).length ? true : undefined,'Provider request was never dispatched');
  await configure(f,{...cfg,version:2,enabled:false,apiKey:undefined});
  const completed=await poll(f,queued.id);
  assert.deepEqual(completed,{id:queued.id,feature:'definition',status:'failed',output:null,error:'AI_DISABLED'});
  assert.equal((await calls(id)).length,1);
});

test('revoked token in flight loses access and a read-only token cannot spend credits',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  const id='slow-'+randomUUID();
  await configure(f,settings(id));
  const token=async (scope:string)=>response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',
    {name:'Проверка области '+scope,scopes:[scope]}),201);
  const read=await token('read');
  const write=await token('write');
  const request=(secret:string,path:string,body?:unknown)=>fetch(f.base+path,{
    method:body?'POST':'GET',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:body?JSON.stringify(body):undefined,
  });
  await response(await request(read.secret,'/ai/features'),200);
  await response(await request(read.secret,'/ai/jobs',definition),403);
  await response(await request(write.secret,'/admin/ai'),403);
  const queued=await response<AiJob>(await request(write.secret,'/ai/jobs',definition),202);
  await response(await request(read.secret,'/ai/jobs/'+queued.id),404);
  await waitFor(async ()=>(await calls(id)).length ? true : undefined,'Provider request was never dispatched');
  await response(await f.request(f.member,'/profile/tokens/'+write.id,'DELETE'),204);
  await response(await request(write.secret,'/ai/jobs/'+queued.id),401);
  const stopped=await waitFor(async ()=>{
    const {rows:[row]}=await f.db.pool.query<{status:string;error:string}>('SELECT status,error FROM ai_jobs WHERE id=$1',[queued.id]);
    return row?.status==='failed'?row:undefined;
  },'Revoked request did not terminate');
  assert.equal(stopped.error,'AI_CONTEXT_CHANGED');
  assert.equal((await f.db.pool.query("SELECT FROM integration_secrets WHERE namespace='ai.job' AND reference=$1",[queued.id])).rowCount,0);
  assert.deepEqual(await credits(f),[1,1]);
});

test('A receipt survives worker restart, failed context verification and duplicate settlement',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AiWorker).onModuleDestroy();
  await promote(f);
  const scenario=randomUUID();
  await configure(f,settings(scenario));
  const jobs=f.app.get(AiJobs);
  const queued=await start(f);
  await jobs.activate(queued.id);
  const original=await jobs.claim();
  assert.ok(original);
  const stored=await jobs.stored(original);
  const {provider,task}=await jobs.admit(original,stored);
  const answer=await f.app.get(AiProvider).chat(provider,task.instructions,task.context).send(AbortSignal.timeout(5000));
  await jobs.received(original,stored,answer);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  await f.db.pool.query('UPDATE ai_jobs SET available_at=now() WHERE id=$1',[queued.id]);
  const restarted=new AiWorker(jobs,f.app.get(AiProvider),f.app.get(EventBus));
  t.after(()=>restarted.onModuleDestroy());
  restarted.onApplicationBootstrap();
  await waitFor(async()=>{
    const {rows:[row]}=await f.db.pool.query('SELECT status,error FROM ai_jobs WHERE id=$1',[queued.id]);
    return row?.status==='failed' && row.error==='AI_CONTEXT_CHANGED' ? true : undefined;
  },'Recovered job did not recheck access');
  await jobs.finish(original,{error:'AI_CONTEXT_CHANGED'});
  await f.db.pool.query('UPDATE users SET active=true WHERE id=$1',[f.member.id]);
  assert.deepEqual(await credits(f),[1,1]);
  assert.equal((await calls(scenario)).length,1);
});

test('A late receipt settles a released reservation once across replicas',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AiWorker).onModuleDestroy();
  await promote(f);
  const scenario=randomUUID();
  await configure(f,settings(scenario));
  const jobs=f.app.get(AiJobs);
  const queued=await start(f);
  await jobs.activate(queued.id);
  const original=await jobs.claim();
  assert.ok(original);
  const stored=await jobs.stored(original);
  const {provider,task}=await jobs.admit(original,stored);
  const answer=await f.app.get(AiProvider).chat(provider,task.instructions,task.context).send(AbortSignal.timeout(5000));
  await jobs.suspend(original);
  assert.deepEqual(await credits(f),[0,0]);
  const reclaimed=await jobs.claim();
  assert.ok(reclaimed?.reservation_released);
  const receipts=await Promise.allSettled([jobs.received(original,stored,answer),jobs.received(original,stored,answer)]);
  assert.ok(receipts.every(result=>result.status==='rejected'),'A displaced worker cannot publish its answer');
  await jobs.reserveAtDispatch(reclaimed);
  await jobs.finish(reclaimed,{error:'AI_CONTEXT_CHANGED'});
  assert.deepEqual(await credits(f),[1,1]);
  assert.equal((await calls(scenario)).length,1);
});

test('An inactive requester is refunded and an expired sending lease is retried within the attempt limit',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AiWorker).onModuleDestroy();
  await promote(f);
  const id=randomUUID();
  await configure(f,settings(id));
  const first=await start(f);
  const next=await response<AiJob>(await f.request(f.viewer,'/ai/jobs','POST',definition),202);
  const crashed=await response<AiJob>(await f.request(f.outsider,'/ai/jobs','POST',definition),202);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.viewer.id]);
  await f.db.pool.query(`UPDATE ai_jobs SET status='sending',charged=true,attempts=1,available_at=clock_timestamp()
    WHERE id=$1`,[crashed.id]);
  const jobs=f.app.get(AiJobs);
  await jobs.activate(first.id);
  await jobs.activate(next.id);
  const restarted=new AiWorker(jobs,f.app.get(AiProvider),f.app.get(EventBus));
  restarted.onApplicationBootstrap();
  try {
    assert.equal((await poll(f,first.id)).status,'succeeded');
    const settled=await waitFor(async ()=>{
      const {rows}=await f.db.pool.query<{id:string;status:string;error:string|null;attempts:number}>(
        "SELECT id,status,error,attempts FROM ai_jobs WHERE id IN ($1,$2) AND status IN ('failed','succeeded')",[next.id,crashed.id]);
      return rows.length===2?new Map(rows.map(row=>[row.id,row])):undefined;
    },'Pending jobs were not resolved');
    assert.equal(settled.get(next.id)?.error,'AI_CONTEXT_CHANGED');
    assert.equal(settled.get(crashed.id)?.status,'succeeded');
    assert.equal(settled.get(crashed.id)?.attempts,2);
    assert.equal((await calls(id)).length,2);
    const usage=await response<{site:{credits:number}}>(await f.request(f.admin,'/admin/ai/usage'),200);
    assert.equal(usage.site.credits,2);
  } finally {
    await restarted.onModuleDestroy();
  }
});

test('the read and system token scopes and AI schemas are documented by OpenAPI',async t=>{
  const f=await issueFixture(t);
  const document=await response<{paths:Record<string,Record<string,unknown>>}>(await fetch(f.base+'/openapi.json'),200);
  const jobs=document.paths['/ai/jobs']??document.paths['/api/ai/jobs'];
  const settingsPath=document.paths['/admin/ai']??document.paths['/api/admin/ai'];
  assert.ok(jobs?.post);
  assert.ok(settingsPath?.put);
  const generation=JSON.stringify(jobs.post);
  const configuration=JSON.stringify(settingsPath.put);
  assert.match(generation,/"202"/);
  assert.match(generation,/"write"/);
  assert.match(configuration,/"system:admin"/);
  assert.match(configuration,/"keyConfigured"/);
});

test('generation and dedicated embedding keys are kept separately and never follow a changed destination',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  const id=randomUUID();
  const embeddingApiKey='local-embedding-key-'+randomUUID();
  const cfg:AiSettingsInput={...settings(id,'anthropic'),features:['definition','similar'],embeddingProvider:'ollama',
    embeddingEndpoint:base+'/'+id+'-vectors',embeddingModel:'multilingual-embedding',embeddingApiKey};
  const first=await configure(f,cfg);
  assert.ok(first.keyConfigured && first.embeddingKeyConfigured);
  assert.ok(!JSON.stringify(first).includes(embeddingApiKey));
  assert.ok(!JSON.stringify(first).includes(providerKey));
  const unchanged=await configure(f,{...cfg,version:first.version,apiKey:undefined,embeddingApiKey:undefined,model:'another-model'});
  assert.ok(unchanged.keyConfigured && unchanged.embeddingKeyConfigured);
  const changed=await configure(f,{...cfg,version:unchanged.version,apiKey:undefined,embeddingApiKey:undefined,
    embeddingEndpoint:base+'/'+randomUUID()});
  assert.equal(changed.keyConfigured,true);
  assert.equal(changed.embeddingKeyConfigured,false);
  const saved=await response<AiSettings>(await f.request(f.admin,'/admin/ai'),200);
  assert.deepEqual(saved,changed);
  assert.equal((await f.db.pool.query("SELECT FROM integration_secrets WHERE namespace='ai.provider'")).rowCount,1);
});

test('excess pending work waits for a free slot within the admission deadline',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  const id='slow-'+randomUUID();
  await configure(f,settings(id));
  await Promise.all([start(f),start(f),start(f)]);
  const elapsed=performance.now();
  const next=await start(f);
  assert.equal(next.status,'queued');
  assert.ok(performance.now()-elapsed>=100,'Pending limit should queue admission briefly');
  const usage=await response<{user:{credits:number}}>(await f.request(f.member,'/ai/usage'),200);
  assert.equal(usage.user.credits,4);
});

test('AI leases rotate between ready owners and limit each owner to one active job',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AiWorker).onModuleDestroy();
  await promote(f);
  await configure(f,settings(randomUUID()));
  const jobs=f.app.get(AiJobs);
  const startFor=async (user:Fixture['member'])=>response<AiJob>(
    await f.request(user,'/ai/jobs','POST',definition),202);
  const first=await startFor(f.member);
  const second=await startFor(f.member);
  const other=await startFor(f.viewer);
  const otherNext=await startFor(f.viewer);

  await jobs.activate(first.id);
  const firstLease=await jobs.claim();
  assert.equal(firstLease?.id,first.id);
  await jobs.finish(firstLease!,{error:'AI_CONTEXT_CHANGED'});

  await jobs.activate(second.id);
  await jobs.activate(other.id);
  assert.equal((await jobs.claim())?.id,other.id,'The owner who has not dispatched gets the next turn');
  await jobs.activate(otherNext.id);
  assert.equal((await jobs.claim())?.id,second.id);
  assert.equal(await jobs.claim(),undefined,'An active lease blocks another job for the same owner');
});

test('a delayed provider call leaves a dispatch slot for another owner',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  const id='fair-'+randomUUID();
  await configure(f,settings(id));
  const delayed=await start(f);
  await waitFor(async ()=>(await calls(id)).length ? true : undefined,'Delayed request was never dispatched');
  const queued=await start(f);
  const other=await response<AiJob>(await f.request(f.viewer,'/ai/jobs','POST',definition),202);
  const completed=await waitFor(async ()=>{
    const result=await response<AiJob>(await f.request(f.viewer,'/ai/jobs/'+other.id),200);
    return ['succeeded','failed'].includes(result.status)?result:undefined;
  },'Second owner did not complete');
  assert.equal(completed.status,'succeeded');
  assert.equal((await response<AiJob>(await f.request(f.member,'/ai/jobs/'+delayed.id),200)).status,'running');
  assert.equal((await response<AiJob>(await f.request(f.member,'/ai/jobs/'+queued.id),200)).status,'queued');
  assert.equal((await calls(id)).length,2);
});

test('service accounts can generate with a write token and system tokens can read AI settings',async t=>{
  const f=await issueFixture(t);
  await promote(f);
  await configure(f,settings(randomUUID()));
  const adminToken=await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',
    {name:'Администрирование ИИ',scopes:['system:admin']}),201);
  const account=await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',
    {name:'Служебный помощник логистики'}),201);
  const token=await response<{secret:string}>(await f.request(f.admin,'/service-accounts/'+account.id+'/tokens','POST',
    {name:'Помощник по документации',scopes:['write']}),201);
  const request=(secret:string,path:string,body?:unknown)=>fetch(f.base+path,{
    method:body?'POST':'GET',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:body?JSON.stringify(body):undefined,
  });
  await response(await request(adminToken.secret,'/admin/ai'),200);
  await response(await request(token.secret,'/admin/ai'),403);
  const queued=await response<AiJob>(await request(token.secret,'/ai/jobs',definition),202);
  const job=await waitFor(async ()=>{
    const result=await response<AiJob>(await request(token.secret,'/ai/jobs/'+queued.id),200);
    return result.status==='succeeded'||result.status==='failed'?result:undefined;
  },'Service account job did not finish');
  assert.equal(job.status,'succeeded');
  const usage=await response<{user:{credits:number}}>(await request(token.secret,'/ai/usage'),200);
  assert.equal(usage.user.credits,1);
});
