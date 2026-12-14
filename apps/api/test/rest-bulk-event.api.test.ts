import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture, response} from './issues-fixture';
import {deliveries, subscribe, until, webhookIssueId, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';

test('REST bulk creation across projects writes one outbox event with all successful issue IDs', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const other = await f.project('PACK');
  const hidden = await f.project('PRIV',f.outsider);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[other.id,f.member.id]);
  const receiver = await webhookReceiver(t, request=>request.reply.writeHead(204).end());
  await subscribe(f,receiver.url,{events:['bulk.completed','issue.created']});
  const {issues,errors} = await response<{issues:{id:string}[];errors:{status:number;failedElementNumber:number}[]}>(
    await f.request(f.member,'/../rest/api/3/issue/bulk','POST',{issueUpdates:[f.main,other,hidden].map(({key})=>({
      fields:{project:{key},summary:'Складская проверка ' + key},
    }))}),201,
  );
  assert.equal(issues.length,2);
  assert.deepEqual(errors.map(({status,failedElementNumber})=>({status,failedElementNumber})),[{status:404,failedElementNumber:2}]);
  const {rows: identity} = await f.db.pool.query<{id:string;public_id:string}>(
    'SELECT id,rest_id::text AS public_id FROM issues WHERE rest_id=ANY($1::bigint[])',[issues.map(({id})=>id)]);
  const internal = new Map(identity.map(({id,public_id})=>[public_id,id]));
  const {rows} = await f.db.pool.query<{issueIds:string[]}>(
    `SELECT ARRAY(SELECT issue_id FROM bulk_task_items WHERE task_id=(payload->>'taskId')::uuid
      AND error_code IS NULL ORDER BY item_index) AS "issueIds" FROM outbox_events WHERE type='bulk.completed'`,
  );
  assert.equal(rows.length,1);
  assert.deepEqual(rows[0]!.issueIds.slice().sort(),issues.map(issue=>internal.get(issue.id)).sort());
  const batch = await until(() => receiver.requests.find(({body})=>body.event === 'bulk.completed')?.body,'project batch delivery');
  const item = await until(() => receiver.requests.find(({body})=>body.event === 'issue.created')?.body,'project issue delivery');
  assert.deepEqual(batch.objects.map(webhookIssueId),[internal.get(issues[0]!.id)]);
  assert.deepEqual(item.objects.map(webhookIssueId),[internal.get(issues[0]!.id)]);
  const {rows:[deliveries]} = await f.db.pool.query<{count:number}>(
    "SELECT count(*)::int AS count FROM webhook_deliveries WHERE event_type IN ('bulk.completed','issue.created')",
  );
  assert.equal(deliveries?.count,2);
});

test('system subscribers receive scoped deliveries from a multi-project REST bulk event', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const other = await f.project('PACK');
  const privateProject = await f.project('HIDE',f.member);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[other.id,f.member.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const receiver = await webhookReceiver(t, request=>request.reply.writeHead(204).end());
  const {item:hook} = await response<{item:{id:string}}>(await f.request(f.admin,'/admin/webhooks','POST',{
    name:'Сводка склада',url:receiver.url,events:['bulk.completed'],
  }),201);
  const {issues} = await response<{issues:{id:string}[]}>(
    await f.request(f.member,'/../rest/api/3/issue/bulk','POST',{issueUpdates:[f.main,other,privateProject].map(({key})=>({
      fields:{project:{key},summary:'Инвентаризация ' + key},
    }))}),201,
  );
  assert.equal(issues.length,3);
  const {rows: identity} = await f.db.pool.query<{id:string;public_id:string}>(
    'SELECT id,rest_id::text AS public_id FROM issues WHERE rest_id=ANY($1::bigint[])',[issues.map(({id})=>id)]);
  const internal = new Map(identity.map(({id,public_id})=>[public_id,id]));
  const completed = await until(async ()=>{
    const jobs = await deliveries(f,hook.id);
    return jobs.length === 3 && jobs.every(job=>['delivered','skipped'].includes(job.status)) ? jobs : undefined;
  },'system subscription finishes all project deliveries');
  assert.deepEqual(completed.filter(job=>job.status === 'skipped').flatMap(job=>job.issue_ids),[internal.get(issues[2]!.id)]);
  const received = receiver.requests.map(request=>request.body);
  assert.deepEqual(received.flatMap(body=>body.objects.map(webhookIssueId)).sort(),[internal.get(issues[0]!.id),internal.get(issues[1]!.id)].sort());
  assert.equal(new Set(received.map(body=>body.id)).size,2);
});
