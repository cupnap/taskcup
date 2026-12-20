import assert from 'node:assert/strict';
import {test} from 'node:test';
import {OutboundClient} from '../src/core/outbound';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {notePause,observePause} from '../src/modules/peer-sync/providers/source-pause';
import {renderWithinBudget} from '../src/modules/peer-sync/providers/record-budget';
import {issueFixture} from './issues-fixture';
import {passFixture,PassSource} from './fixtures/project-sync-pass';
import {connected,trackers} from './fixtures/source-trackers';
import {until,withWebhookEnv} from './fixtures/webhooks';

const pauseOf=async(run:()=>Promise<unknown>)=>{
  let asked=0;
  await observePause(run,async ms=>{asked=ms;});
  return asked;
};

// https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rate-limits: "a successful reply can also carry Retry-After".
for (const [provider,{setup,kept}] of Object.entries(trackers)) {
  test(provider+' keeps an answer that also asks to wait, and waits before the next page',async t=>{
    withWebhookEnv(t);
    const remote=await setup(t),{app}=await issueFixture(t);
    remote.store(kept);
    const request=OutboundClient.prototype.request;
    t.mock.method(OutboundClient.prototype,'request',async function (this:OutboundClient,...input:Parameters<typeof request>) {
      const reply=await request.apply(this,input);
      return {...reply,headers:{...reply.headers,'retry-after':'7'}};
    });
    const source=await connected(app,provider,remote);
    const asked=await pauseOf(async()=>{
      const issue=await source.readIssue!(remote.project,remote.issue,{projectKey:remote.project.key});
      assert.equal(issue.availability,'available');
    });
    assert.ok(asked>5000 && asked<=7000,'asked to wait '+asked+' ms');
  });
}

for (const [provider,{setup}] of Object.entries(trackers)) {
  test(provider+' tells a project it does not show from a source that is down',async t=>{
    withWebhookEnv(t);
    const remote=await setup(t),{app}=await issueFixture(t);
    const request=OutboundClient.prototype.request;
    let status=403;
    t.mock.method(OutboundClient.prototype,'request',async function (this:OutboundClient,...input:Parameters<typeof request>) {
      return {...await request.apply(this,input),status};
    });
    const source=await connected(app,provider,remote);
    const reason=async()=>source.environment!(remote.project)
      .then(environment=>source.issues(remote.project,{page:null,watermark:null},{projectKey:remote.project.key,environment})).then(()=>'read',(error:unknown)=>error instanceof SourceFailure?error.reason:String(error));
    assert.ok(['unavailable','authorization'].includes(await reason()),provider+' 403: '+await reason());
    status=503;
    assert.equal(await reason(),'retry');
  });
}

test('a page stops between its groups when the source asks to wait',async()=>{
  const rows=[1,2,3,4,5,6];
  const read=(stop:(row:number)=>void)=>async(group:number[])=>{
    for (const row of group) stop(row);
    return {items:group,problems:[]};
  };
  const asks=await observePause(()=>renderWithinBudget(rows,2,read(row=>{if (row===3) notePause({'retry-after':'7'});})),async()=>{});
  assert.deepEqual(asks.items,[1,2,3,4]);
  let waited=0;
  const refused=await observePause(()=>renderWithinBudget(rows,2,read(row=>{if (row===5) throw new SourceFailure('retry',7000);})),async ms=>{waited=ms;});
  assert.deepEqual(refused.items,[1,2,3,4]);
  assert.ok(waited>5000,'the wait of the refused request is kept with the page');
  await assert.rejects(renderWithinBudget(rows,2,read(()=>{throw new SourceFailure('retry',7000);})),/retry/u,'nothing was read');
});

test('a transfer keeps the page it has read and waits as long as the source asked',async t=>{
  const source=new PassSource(6,2);
  source.before=async(operation,cursor)=>{if (operation==='issues' && cursor==='2') notePause({'retry-after':'3600'});};
  const f=await passFixture(t,source);
  await f.start();
  const preview=[null,'2','4'];
  const waiting=await until(async()=>(await f.db.pool.query<{wait:number;issues:number}>(`SELECT extract(epoch FROM ready_at-now())::float8 AS wait,
    (SELECT count(*)::int FROM peer_sync_bindings b WHERE b.site_id=p.site_id) AS issues FROM peer_project_passes p
    WHERE lease IS NULL AND ready_at>now()+interval '1 minute'`)).rows[0],'the transfer does not wait',15_000);
  assert.ok(waiting.wait>3500 && waiting.wait<=3600,String(waiting.wait));
  assert.equal(waiting.issues,4,'both pages are saved');
  assert.deepEqual(source.calls.filter(call=>call.operation==='issues').map(call=>call.cursor),[...preview,null,'2']);
});
