import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';
import { issueFixture } from './issues-fixture';
import { createIssue, subscribe, until, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';

const tables = ['webhook_subscriptions','webhook_deliveries','webhook_attempts','webhook_stream_entries','webhook_claim_slots','issues','outbox_events'];

for (const backlog of [10000,50000]) for (const mode of perfStatsModes()) {
  test(`healthy p95 with ${backlog} updates blocked behind one retry, ${mode}`, async t => {
    withWebhookEnv(t);
    const f = await issueFixture(t);
    const receiver = await webhookReceiver(t, ({path,reply}) => reply.writeHead(path === '/down' ? 503 : 204).end());
    const down = await subscribe(f,receiver.url+'/down');
    const hot = await createIssue(f,'Горячая задача, которую правят весь день');
    await subscribe(f,receiver.url+'/healthy',{events:['issue.created']});
    await disablePerfAutoAnalyze(f.db.pool,tables);
    await f.db.pool.query(
      `INSERT INTO webhook_deliveries(subscription_id,event_id,event_type,event_at,project_id,actor_id,
         targets,issue_ids,status,available_at,created_at,attempt_count)
       SELECT $1,gen_random_uuid(),'issue.updated',now()-interval '1 hour',$2,$3,
         jsonb_build_array(jsonb_build_object('issueId',$4::uuid)),ARRAY[$4::uuid],
         CASE WHEN n=0 THEN 'retry' ELSE 'pending' END,
         CASE WHEN n=0 THEN now()+interval '1 hour' ELSE now()-interval '1 hour'+n*interval '10 milliseconds' END,
         now()-interval '1 hour'+n*interval '10 milliseconds',CASE WHEN n=0 THEN 5 ELSE 0 END
       FROM generate_series(0,$5::int) n ORDER BY n`, [down.id,f.main.id,f.admin.id,hot.id,backlog],
    );
    await analyzePerfTables(f.db.pool,mode,tables);
    for (let run=1; run<=3; run++) {
      const samples: number[] = [];
      for (let i=0; i<20; i++) {
        const title = `Срочная заявка ${run}/${i}`;
        const before = performance.now();
        await createIssue(f,title);
        const received = await until(() => receiver.requests.find(({path,body}) => path === '/healthy' &&
          body.objects[0]?.kind === 'issue' && body.objects[0].fields?.title === title),title+' delivery timed out',10000);
        samples.push(received.time-before);
      }
      const p95 = samples.sort((a,b) => a-b)[Math.ceil(samples.length*0.95)-1]!;
      console.log(`webhooks blocked=${backlog} ${mode} run=${run} p95=${p95.toFixed(2)}ms n=${samples.length}`);
      assert.ok(p95 < 2000,`healthy delivery p95=${p95.toFixed(2)}ms exceeded 2000ms`);
      assert.ok(receiver.requests.every(({path}) => path !== '/down'),'updates never overtake their retrying predecessor');
    }
  });
}
