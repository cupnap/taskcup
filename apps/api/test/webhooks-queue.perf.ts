import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { IssueOptions } from '@taskcup/shared';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';
import { issueFixture, response } from './issues-fixture';
import { createIssue, subscribe, until, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';

const tables = ['webhook_subscriptions','webhook_deliveries','webhook_attempts','webhook_stream_entries','webhook_claim_slots','issues','outbox_events'];

async function queueSample(t: TestContext, mode: 'stale' | 'fresh', run: number) {
  withWebhookEnv(t, {OUTBOUND_TIMEOUT_MS:'60000'});
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({path,reply}) => {
    if (path !== '/hanging') reply.writeHead(204).end();
  });
  await disablePerfAutoAnalyze(f.db.pool,tables);
  const gate = await f.db.pool.connect();
  await gate.query('BEGIN');
  await gate.query('SELECT slot FROM webhook_claim_slots FOR UPDATE');
  try {
    const subscriptions = [];
    for (let n=0; n<50; n++) {
      const route = n === 0 ? '/hanging' : n === 1 ? '/healthy' : '/busy/'+n;
      subscriptions.push(await subscribe(f,receiver.url+route,{
        name:'Складской маршрут № '+(n+1), events:n === 1 ? ['issue.created'] : ['issue.updated'],
      }));
    }
    const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
    const {rows:issues} = await f.db.pool.query<{id:string}>(
      `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,author_id,labels)
       SELECT $1,1000+n,$2,$3,$4,'Комплектование заказа № '||n,'Проверить спецификацию заказа и схему укладки грузов.',$5,
         ARRAY['warehouse','logistics'] FROM generate_series(1,400) n RETURNING id`,
      [f.main.id,options.types.find(type => type.isDefault)!.id,options.statuses.find(status => status.isDefault)!.id,
        options.priorities.find(priority => priority.isDefault)!.id,f.admin.id],
    );
    await f.db.pool.query(
      `INSERT INTO webhook_deliveries(subscription_id,event_id,event_type,event_at,project_id,actor_id,
          targets,issue_ids,created_at,available_at)
       SELECT s.id,gen_random_uuid(),s.events[1],now()-n*interval '60 milliseconds',$2,$3,
         jsonb_build_array(jsonb_build_object('issueId',i.id)),ARRAY[i.id],
         now()-n*interval '60 milliseconds',now()-n*interval '60 milliseconds'
       FROM webhook_subscriptions s CROSS JOIN generate_series(1,200) n
       CROSS JOIN LATERAL (SELECT ($4::uuid[])[1+((array_position($1::uuid[],s.id)-1)*53+n*7)%400] id) i`,
      [subscriptions.map(item => item.id),f.main.id,f.admin.id,issues.map(issue => issue.id)],
    );
    const {rows:[seed]} = await f.db.pool.query<{events:number;subscriptions:number}>(
      "SELECT count(*)::int AS events,count(DISTINCT subscription_id)::int AS subscriptions FROM webhook_deliveries WHERE status='pending'",
    );
    assert.deepEqual(seed,{events:10000,subscriptions:50});
    await analyzePerfTables(f.db.pool,mode,tables);
  } finally {
    await gate.query('COMMIT');
    gate.release();
  }
  await until(() => receiver.requests.find(request => request.path === '/hanging'),'first receiver is physically holding a delivery');
  const submitted = new Map<string,number>();
  for (let round=0; round<5; round++) {
    await Promise.all(Array.from({length:6}, async (_, index) => {
      const title = 'Срочная отгрузка по заявке '+(round*6+index+1);
      submitted.set(title,performance.now());
      await createIssue(f,title,{labels:['warehouse','urgent']});
    }));
  }
  const samples = await until(() => {
    const latencies = receiver.requests.flatMap(({body,path,time}) => {
      const object = body.objects[0];
      if (path !== '/healthy' || object?.kind !== 'issue') return [];
      const from = object.fields && submitted.get(object.fields.title);
      return from === undefined ? [] : [time-from];
    });
    return latencies.length === submitted.size ? latencies : undefined;
  }, 'healthy subscription received every live event', 30000);
  const hanging = receiver.requests.filter(request => request.path === '/hanging');
  assert.ok(hanging.length > 0 && hanging.every(item => !item.reply.writableEnded && !item.reply.destroyed), 'the downstream is still hung');
  assert.ok(receiver.requests.some(({path}) => path.startsWith('/busy/')), 'background subscriptions also made progress');
  const p95 = samples.sort((a,b)=>a-b)[Math.ceil(samples.length*0.95)-1]!;
  console.log(`webhooks 10k/50 ${mode} run=${run} p95=${p95.toFixed(2)}ms n=${samples.length}`);
  assert.ok(p95 < 2000, `healthy delivery p95=${p95.toFixed(2)}ms exceeded 2000ms`);
}

test('live events reach a healthy subscription in under two seconds at p95 with 10k queued on 50 endpoints', async t => {
  for (const mode of perfStatsModes())
    for (let run=1; run<=3; run++)
      await t.test(`${mode} ${run}`, subtest => queueSample(subtest,mode,run));
});
