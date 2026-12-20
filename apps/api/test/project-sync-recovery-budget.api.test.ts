import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {OutboundClient} from '../src/core/outbound';
import {PeerSyncStore} from '../src/modules/peer-sync/sync-store';
import {GitHubClient} from '../src/modules/peer-sync/providers/github-http';
import {checkStatus} from '../src/modules/peer-sync/providers/source-http';
import {sourceOutbound,withinRecoveryBudget} from '../src/modules/peer-sync/project-recovery-budget';
import {sourceWritebackProviders} from '@taskcup/shared';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {github} from './fixtures/source-writeback';
import {DetailedSource,prepared,recover,windows,bodies,elapse,refill} from './fixtures/project-recovery';

test('ClickUp recovery cannot spend more than half of the minute budget',async t=>{
  const source=new DetailedSource(150,50);
  const f=await prepared(t,source,{comments:1},'clickup');
  await recover(f);
  await f.idle();
  // Warm up, then count two consecutive 30 second turns.
  await windows(f,3);
  const before=(await bodies(f)).length;
  await windows(f,2);
  const read=(await bodies(f)).length-before;
  assert.ok(read>0 && read<=50,'requests in one minute: '+read);
});

test('recovery counts every HTTP request against the limit advertised by GitHub',async t=>{
  const source=new DetailedSource(8,8);
  const f=await prepared(t,source,{comments:1},'github');
  const client=new GitHubClient(f.app.get(PeerSyncStore),{id:f.site.id,projectId:f.main.id,baseUrl:github.baseUrl,
    provider:'github',version:1,available:true,oauthPeerId:null},'fixture',new AbortController().signal);
  let requests=0;
  t.mock.method(OutboundClient.prototype,'request',async()=>{
    requests++;
    return {status:200,headers:{'x-ratelimit-limit':'960','x-ratelimit-remaining':String(960-requests)},body:Buffer.from('[]')};
  });
  const details=source.details.bind(source);
  source.details=async(...args)=>{
    await client.get('/repos/shop/store/issues/1/comments');
    await client.get('/repos/shop/store/issues/1/comments?page=2');
    return details(...args);
  };
  await recover(f);
  await f.idle();
  assert.equal(requests,4,'half of 960 requests/hour allows four requests per 30 seconds');
  assert.equal((await bodies(f)).length,2);
  await f.wake();
  await f.idle();
  assert.equal(requests,4);
});

test('projects sharing a connection cannot double its recovery allowance',async t=>{
  const f=await prepared(t,new DetailedSource(1),{comments:1});
  const read=()=>withinRecoveryBudget(f.db,{source:f.site.id,provider:'gitlab'},async()=>{});
  const results=await Promise.all(Array.from({length:12},read));
  assert.equal(results.filter(Boolean).length,5);
});

test('all source writers meter list requests and downloads through the same transport',async()=>{
  for (const provider of sourceWritebackProviders) {
    const name=provider==='gitlab'?'gitlab-project':provider;
    const http=await readFile(resolve(__dirname,'../src/modules/peer-sync/providers/'+name+'-http.ts'),'utf8');
    assert.match(http,/sourceOutbound\(/u,provider);
    assert.doesNotMatch(http,/\bsiteOutbound\(/u,provider);
  }
});

// Every request of the source goes through the metered transport, as in production.
async function priced(t:TestContext,provider:'youtrack'|'redmine'|'azure-devops'|'gitlab'|'monday'|'asana',issues:number,perPage:number,
  reply:()=>{status:number;headers:Record<string,string>}=()=>({status:200,headers:{}})) {
  const source=new DetailedSource(issues,issues);
  const f=await prepared(t,source,{comments:1},provider);
  let requests=0;
  t.mock.method(OutboundClient.prototype,'request',async()=>{requests++;return {...reply(),body:Buffer.from('[]')};});
  const outbound=sourceOutbound(f.db.pool),details=source.details.bind(source);
  source.details=async(...args)=>{
    for (let i=0;i<perPage;i++) checkStatus(await outbound.request('https://warehouse.example/comments'));
    return details(...args);
  };
  await recover(f);
  await f.idle();
  return {f,count:()=>requests};
}

for (const [provider,limit] of [['youtrack',30],['redmine',30],['azure-devops',15],['asana',25]] as const)
  test(provider+' recovery sends '+limit+' requests in 30 seconds',async t=>{
    const {f,count}=await priced(t,provider,80,1);
    // The real seconds of the test earn a few requests on top.
    const first=count();
    assert.ok(first>=limit && first<=limit+5,'first turn: '+first);
    await elapse(f,0.5);
    const second=count()-first;
    assert.ok(second>=limit-1 && second<=limit+5,'second turn: '+second);
  });

test('a page dearer than the allowance is read whole and paid for by the next ones',async t=>{
  const {f,count}=await priced(t,'gitlab',4,8);
  assert.equal(count(),8,'GitLab without limit headers allows five requests in 30 seconds');
  await elapse(f,0.5);
  assert.ok(count()<=16);
  await elapse(f,0.5,8);
  assert.equal((await bodies(f)).length,4);
  assert.equal(count(),32,'no request is repeated');
  assert.deepEqual((await f.status())?.problems.filter(p=>p.reason==='retry'),[]);
});

test('monday.com recovery leaves three quarters of the smallest daily allowance',async t=>{
  const {f,count}=await priced(t,'monday',70,1);
  await elapse(f,29,50);
  assert.ok(count()>=45 && count()<=52,'calls in a day: '+count());
});

test('a refusal over the limit slows recovery down until the source answers again',async t=>{
  let limited=false;
  const {f,count}=await priced(t,'youtrack',200,1,()=>({status:limited?429:200,headers:limited?{'retry-after':'60'}:{}} as {status:number;headers:Record<string,string>}));
  assert.ok(count()>=30);
  limited=true;
  for (let i=0;i<2;i++) {
    await refill(f);
    await elapse(f,2);
  }
  limited=false;
  await f.db.pool.query('UPDATE peer_project_recovery_pages SET attempts=0');
  await refill(f);
  const before=count();
  await elapse(f,2);
  const slow=count()-before;
  assert.ok(slow>0 && slow<=20,'requests after two refusals: '+slow);
  for (let i=0;i<4;i++) {await refill(f);await elapse(f,0.5);}
  assert.equal((await f.db.pool.query('SELECT pace FROM peer_project_recovery_limits')).rows[0].pace,1);
});
