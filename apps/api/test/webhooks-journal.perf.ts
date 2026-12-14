import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from '@taskcup/shared';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';
import { issueFixture, response } from './issues-fixture';
import { createIssue, subscribe, webhookPath, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';

test('a seven-day keyset journal stays under 200ms at p95 on one million deliveries', async t => {
  withWebhookEnv(t, {WEBHOOK_LOG_RETENTION_DAYS:'30'});
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({reply}) => { reply.writeHead(204).end(); });
  const item = await subscribe(f,receiver.url, {enabled:false,events:['issue.created']});
  const work = [];
  for (let i=0; i<24; i++) work.push(await createIssue(f,'Архивная накладная Центрального склада № '+(i+1)));
  const tables = ['webhook_deliveries','webhook_subscriptions','webhook_attempts','issues'];
  const now = new Date();
  const start = new Date(now.getTime()-7*86400000);
  const route = webhookPath(f)+'/'+item.id+'/deliveries?limit=50&from='+encodeURIComponent(start.toISOString())+
    '&to='+encodeURIComponent(now.toISOString());
  await response(await f.request(f.admin,route),200);
  await disablePerfAutoAnalyze(f.db.pool,tables);
  for (let batch=0; batch<20; batch++) {
    await f.db.pool.query(
      `INSERT INTO webhook_deliveries(subscription_id,event_id,event_type,event_at,project_id,actor_id,
          targets,issue_ids,status,created_at,finished_at,attempt_count,response_code)
       SELECT $2,gen_random_uuid(),CASE WHEN n%11=0 THEN 'webhook.test' ELSE 'issue.created' END,stamp,$4,$5,
         CASE WHEN n%11=0 THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('issueId',id)) END,
         CASE WHEN n%11=0 THEN '{}'::uuid[] ELSE ARRAY[id] END,
         CASE WHEN n%7=0 THEN 'failed' ELSE 'delivered' END,stamp,stamp+interval '100 milliseconds',
         CASE WHEN n%37=0 THEN 2 ELSE 1 END,CASE WHEN n%7=0 THEN 422 ELSE 204 END
       FROM generate_series($1*50000+1,($1+1)*50000) n
       CROSS JOIN LATERAL (SELECT $3::timestamptz-n*interval '2 seconds' stamp,($6::uuid[])[n%24+1] id) d`,
      [batch,item.id,now,f.main.id,f.admin.id,work.map(issue=>issue.id)],
    );
  }
  assert.equal((await f.db.pool.query('SELECT count(*)::int AS count FROM webhook_deliveries')).rows[0]!.count,1000000);
  for (const mode of perfStatsModes()) {
    await analyzePerfTables(f.db.pool,mode,tables);
    for (let run=1; run<=3; run++) {
      const samples: number[] = [];
      for (let round=0; round<7; round++) {
        for (const status of ['', '&status=delivered','&status=failed']) {
          let cursor: string | null = null;
          let newest = now.getTime()+1;
          const ids = new Set<string>();
          for (let page=0; page<3; page++) {
            const before = performance.now();
            const items: Page<{createdAt:string; id:string; status:string}> = await response(
              await f.request(f.admin,route+status+(cursor ? '&cursor='+encodeURIComponent(cursor) : '')),200,
            );
            if (round) samples.push(performance.now()-before);
            assert.equal(items.items.length,50);
            assert.ok(items.nextCursor);
            for (const entry of items.items) {
              const at = new Date(entry.createdAt).getTime();
              assert.ok(at >= start.getTime() && at <= newest);
              assert.ok(!ids.has(entry.id),'keyset pages do not repeat rows');
              if (status) assert.equal(entry.status,status.split('=')[1]);
              ids.add(entry.id);
              newest = at;
            }
            cursor = items.nextCursor;
          }
        }
      }
      const p95 = samples.sort((a,b)=>a-b)[Math.ceil(samples.length*0.95)-1]!;
      console.log(`webhooks journal 1M/7d ${mode} run=${run} p95=${p95.toFixed(2)}ms n=${samples.length}`);
      assert.ok(p95 < 200,`journal p95=${p95.toFixed(2)}ms exceeded 200ms`);
    }
  }
});
