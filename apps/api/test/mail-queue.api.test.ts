import assert from 'node:assert/strict';
import {fork, type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {test, type TestContext} from 'node:test';
import {defaultMailPreferences, type Issue} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {DiagnosticJobs} from '../src/core/diagnostics/jobs';
import {SecretStore} from '../src/modules/secrets';
import {MailWorker} from '../src/modules/mail/worker';
import {claimMailDelivery} from '../src/modules/mail/delivery-claims';
import {createGreenmailAccount, readMailbox} from './fixtures/greenmail';
import {eventually, mailFixture} from './fixtures/mail-test';
import {smtpRelay} from './fixtures/smtp-relay';
import {slowRelay} from './fixtures/slow-relay';
import {response} from './issues-fixture';
import {requestPriorityMail, seedDigestBacklog, verifiedPriorityRecipient} from './fixtures/mail-priority';

const mid = (id: string) => '<taskcup.' + id + '@taskcup.invalid>';

function countPasswordReads(t:TestContext, store:SecretStore) {
  const read = store.read.bind(store);
  let count = 0;
  t.mock.method(store, 'read', (...args:Parameters<SecretStore['read']>) => {
    if (args[1].namespace === 'mail' && args[1].reference === 'smtp-password') count++;
    return read(...args);
  });
  return () => count;
}

function itemJson(issue: Issue, projectId: string, actorId: string) {
  return JSON.stringify([{kind: 'updated', fields: ['title'], issueId: issue.id, projectId, actorId, at: new Date().toISOString()}]);
}

test('one project can use all eight SMTP slots while 24 messages drain', async t => {
  const relay = await slowRelay(t, 300);
  const f = await mailFixture(t);
  await f.recipient(f.member, {...defaultMailPreferences, timing: 'immediate'});
  const issue = await f.issue('Массовое уведомление по одному проекту');
  await delay(1500);
  const {rows} = await f.db.pool.query<{id: string}>(`INSERT INTO mail_delivery(user_id,issue_id,items,available_at)
    SELECT $1,$2,$3,now()-interval '5 seconds' FROM generate_series(1,24) RETURNING id`,
  [f.member.id, issue.id, itemJson(issue, f.main.id, f.admin.id)]);
  const ids = rows.map(({id}) => id);
  await f.configureSmtp('127.0.0.1', relay.port);
  let maxDb = 0;
  await eventually(async () => {
    const {rows: states} = await f.db.pool.query<{state: string; n: number}>(
      'SELECT state,count(*)::int AS n FROM mail_delivery WHERE id=ANY($1::uuid[]) GROUP BY state', [ids]);
    const active = states.filter(({state}) => state === 'preparing' || state === 'sending').reduce((a, {n}) => a + n, 0);
    maxDb = Math.max(maxDb, active);
    return states.length === 1 && states[0]!.state === 'sent' ? true : undefined;
  }, 'not drained', 60_000);
  t.diagnostic('Peak active leases: ' + maxDb + ', peak concurrent SMTP DATA: ' + relay.stats.maxInData);
  assert.equal(maxDb, 8);
  assert.ok(relay.stats.maxInData > 2);
});

async function recordClaimOrder(f:Awaited<ReturnType<typeof mailFixture>>) {
  await f.db.pool.query(`
    CREATE TABLE mail_test_claim_order (sequence bigint GENERATED ALWAYS AS IDENTITY, id uuid);
    CREATE FUNCTION record_mail_test_claim_order() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO mail_test_claim_order(id) VALUES(NEW.id); RETURN NULL; END
    $$;
    CREATE TRIGGER record_mail_test_claim_order AFTER UPDATE OF attempts ON mail_delivery FOR EACH ROW
    WHEN (NEW.attempts>OLD.attempts) EXECUTE FUNCTION record_mail_test_claim_order();
  `);
}

async function sentRank(f:Awaited<ReturnType<typeof mailFixture>>, id:string) {
  await eventually(async () => (await f.db.pool.query(
    "SELECT FROM mail_delivery WHERE id=$1 AND state='sent'",[id])).rowCount ? true : undefined,'priority mail was not sent',30_000);
  const {rows:[rank]} = await f.db.pool.query<{position:number}>(
    'SELECT min(sequence)::int AS position FROM mail_test_claim_order WHERE id=$1',[id]);
  return rank!.position;
}

// Only personal transactional letters, one per owner, then a new owner.
test('a new transactional owner is served at the tail of the first round of 120 waiting owners', async t => {
  const relay = await slowRelay(t,100);
  const f = await mailFixture(t);
  const sink = await createGreenmailAccount();
  await f.db.pool.query(`WITH owners AS (
    INSERT INTO users(email,name,language)
    SELECT 'wave'||n||'-'||gen_random_uuid()||'@taskcup.test','Получатель уведомления '||n,'ru'
    FROM generate_series(1,120) n RETURNING id)
    INSERT INTO mail_delivery(user_id,test_to,available_at)
    SELECT id,$1,now()-interval '10 seconds' FROM owners`,[sink.email]);
  const {rows:[newcomer]} = await f.db.pool.query<{id:string}>(
    'INSERT INTO mail_delivery(user_id,test_to,available_at) VALUES ($1,$2,now()) RETURNING id',[f.viewer.id,sink.email]);
  await recordClaimOrder(f);
  await f.configureSmtp('127.0.0.1',relay.port);
  const rank = await sentRank(f,newcomer!.id);
  t.diagnostic('New owner claim position '+rank+' of 121');
  assert.equal(rank, 121, 'the new owner follows the 120 waiting owners within one round');
});

test('r2 security: password reset claims first after 120 personal transactional deliveries',async t => {
  const relay = await slowRelay(t,100);
  const f = await mailFixture(t);
  const sink = await createGreenmailAccount();
  const {email} = await verifiedPriorityRecipient(f);
  await f.configureSmtp('127.0.0.1',relay.port);
  await f.db.pool.query("UPDATE mail_smtp SET retry_after='infinity'");
  await f.db.pool.query(`WITH owners AS (
    INSERT INTO users(email,name,language)
    SELECT 'wave'||n||'-'||gen_random_uuid()||'@taskcup.test','Получатель уведомления '||n,'ru'
    FROM generate_series(1,120) n RETURNING id)
    INSERT INTO mail_delivery(user_id,test_to,available_at)
    SELECT id,$1,now()-interval '10 seconds' FROM owners`,[sink.email]);
  await requestPriorityMail(f,'password reset',email);
  const reset = await eventually(async () => (await f.db.pool.query<{id:string}>(`SELECT id FROM mail_delivery
    WHERE user_id=$1 AND security_kind='password-reset' AND available_at<=now()`,[f.member.id])).rows[0],'reset did not queue');
  await recordClaimOrder(f);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  assert.equal(await sentRank(f,reset.id),1,'security mail must claim the first slot');
});

test('r3 starve: an older filter subscription gets a turn during the notification backlog',async t => {
  const f = await mailFixture(t);
  await verifiedPriorityRecipient(f);
  const issue = await f.issue('Поток уведомлений по складу');
  await seedDigestBacklog(f,1,1);
  const {rows:[bulk]} = await f.db.pool.query<{id:string}>(`UPDATE mail_delivery SET available_at=now()-interval '1 hour'
    WHERE notice_owner_id IS NOT NULL RETURNING id`);
  await f.db.pool.query(`INSERT INTO mail_delivery(user_id,issue_id,items,available_at)
    SELECT $1,$2,$3,now()-interval '1 second' FROM generate_series(1,60)`,[f.member.id,issue.id,itemJson(issue,f.main.id,f.admin.id)]);
  await recordClaimOrder(f);
  await f.configureSmtp();
  const rank = await sentRank(f,bulk!.id);
  const {rows:[completed]} = await f.db.pool.query<{before:number}>(`SELECT count(*)::int AS before FROM mail_delivery
    WHERE issue_id=$1 AND state='sent' AND completed_at<(SELECT completed_at FROM mail_delivery WHERE id=$2)`,[issue.id,bulk!.id]);
  t.diagnostic(`Subscription claim position ${rank}, ${completed!.before} newer notifications accepted before it`);
  assert.ok(rank<=5,'a subscription must claim a slot among the first five ready deliveries');
  assert.ok(completed!.before<16,'the subscription must reach SMTP within two default worker windows');
});

test('mail queue limits are admin-only, validated, and reject stale updates',async t => {
  const f = await mailFixture(t);
  const url = '/admin/mail/queue/limits';
  const defaults = {version:1,ownerInFlight:2,workerBatch:8,subscriptionPending:32};
  assert.deepEqual(await response(await f.request(f.admin,url),200),defaults);
  await response(await f.request(f.member,url),403);
  await response(await f.request(f.member,url,'PATCH',defaults),403);
  await response(await f.request(f.admin,url,'PATCH',{...defaults,workerBatch:0}),400);
  const changed = {...defaults,ownerInFlight:3,workerBatch:4,subscriptionPending:10};
  assert.deepEqual(await response(await f.request(f.admin,url,'PATCH',changed),200),{...changed,version:2});
  await response(await f.request(f.admin,url,'PATCH',defaults),409);
  assert.deepEqual(await response(await f.request(f.admin,url),200),{...changed,version:2});
});

test('owner heads follow concurrent releases, retries, cancellation and delayed mail',async t => {
  const f = await mailFixture(t);
  const {pool} = f.db;
  const claim = () => f.db.transaction(({client}) => claimMailDelivery<{id:string}>(client));
  const insert = async (availableAt:string) => (await pool.query<{id:string}>(
    'INSERT INTO mail_delivery(user_id,available_at) VALUES ($1,$2) RETURNING id',[f.member.id,availableAt])).rows[0]!.id;
  const older = await insert('infinity');
  const newer = await insert('infinity');
  const delayed = await insert('2100-01-01T00:00:00Z');
  assert.equal(await claim(),undefined);
  await Promise.all([
    pool.query("UPDATE mail_delivery SET available_at=now()-interval '1 hour' WHERE id=$1",[older]),
    pool.query("UPDATE mail_delivery SET available_at=now()-interval '1 minute' WHERE id=$1",[newer]),
  ]);
  assert.equal((await claim())?.id,older);
  await pool.query("UPDATE mail_delivery SET state='retry',available_at=now()+interval '10 minutes' WHERE id=$1",[older]);
  await pool.query('DELETE FROM mail_delivery WHERE id=$1',[newer]);
  assert.equal(await claim(),undefined);
  await pool.query("UPDATE mail_delivery SET available_at=now()-interval '10 seconds' WHERE id=$1",[older]);
  assert.equal((await claim())?.id,older);
  await pool.query("UPDATE mail_delivery SET available_at=now()-interval '1 second' WHERE id=$1",[delayed]);
  assert.equal((await claim())?.id,delayed);
  assert.equal(await claim(),undefined);
});

test('a locked mail head does not block other owners or the next letter from the same owner',async t => {
  const f = await mailFixture(t);
  const {pool} = f.db;
  const {rows:[first,next]} = await pool.query<{id:string}>(`INSERT INTO mail_delivery(user_id,available_at)
    VALUES ($1,now()-interval '20 seconds'),($1,now()-interval '10 seconds') RETURNING id`,[f.member.id]);
  const {rows:[other]} = await pool.query<{id:string}>(`INSERT INTO mail_delivery(user_id) VALUES ($1) RETURNING id`,[f.viewer.id]);
  const holding = await pool.connect();
  try {
    await holding.query('BEGIN');
    await holding.query('SELECT FROM mail_delivery WHERE id=$1 FOR SHARE',[first!.id]);
    const claim = await f.db.transaction(({client}) => claimMailDelivery<{id:string}>(client));
    assert.equal(claim?.id,other!.id,'the second owner must get a turn while the first head is locked');
    assert.equal((await f.db.transaction(({client}) => claimMailDelivery<{id:string}>(client)))?.id,next!.id);
  } finally {
    await holding.query('ROLLBACK');
    holding.release();
  }
});

test('two running SMTP replicas apply the same delivery window from the admin API',async t => {
  const relay = await smtpRelay(t,'holdDataPermission');
  const replicas = new Map<ChildProcess,Promise<unknown>>();
  t.after(async () => {
    for (const child of replicas.keys()) if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
    await Promise.all(replicas.values());
  });
  const f = await mailFixture(t,async () => {
    const app = await createApp();
    app.get(MailWorker).onApplicationBootstrap = () => undefined;
    return app;
  });
  const url = '/admin/mail/queue/limits';
  const limits = {version:1,ownerInFlight:2,workerBatch:1,subscriptionPending:32};
  await response(await f.request(f.admin,url,'PATCH',limits),200);
  const inbox = await createGreenmailAccount();
  await f.db.pool.query(`INSERT INTO mail_delivery(user_id,test_to)
    SELECT $1,$2 FROM generate_series(1,10)`,[f.member.id,inbox.email]);
  await f.configureSmtp('127.0.0.1',relay.port);
  async function start() {
    const child = fork('test/fixtures/mail-replica.ts',{execArgv:['--import','tsx']});
    replicas.set(child,once(child,'exit'));
    const [ready] = await once(child,'message',{signal:AbortSignal.timeout(12_000)});
    assert.equal(ready,'ready');
  }
  const slots = async () => (await f.db.pool.query<{n:number}>(`SELECT count(*)::int AS n FROM mail_delivery
    WHERE state='preparing' AND test_to=$1 AND claim_worker_id IS NOT NULL GROUP BY claim_worker_id ORDER BY n`,[inbox.email]))
    .rows.map(({n})=>n);
  await Promise.all([start(),start()]);
  await eventually(async () => relay.stats().dataReady>=2 || undefined,'initial slots did not reach SMTP');
  await delay(500);
  assert.deepEqual(await slots(),[1,1],'replicas ignored the initial window');
  await response(await f.request(f.admin,url,'PATCH',{...limits,version:2,workerBatch:3}),200);
  await eventually(async () => relay.stats().dataReady>=6 || undefined,'running workers did not adopt the window');
  assert.deepEqual(await slots(),[3,3]);
});

test('r2 drop: SMTP drops while reused sessions hold unacknowledged DATA', async t => {
  const relay = await smtpRelay(t, 'healthy');
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member, {...defaultMailPreferences, timing: 'immediate'});
  await f.configureSmtp('127.0.0.1', relay.port);
  const sent = async (issue: Issue) => eventually(async () => (await f.queue(issue.id)).find(job => job.state === 'sent'), 'not sent ' + issue.key);
  await sent(await f.issue('Первое письмо открывает сессию'));
  await sent(await f.issue('Второе письмо переиспользует сессию'));
  const warm = relay.stats();
  relay.mode('holdAcknowledgement');
  const held = [];
  for (let n = 0; n < 4; n++) held.push(await f.issue('Письмо в обрыве ' + n));
  await eventually(async () => relay.stats().accepted - warm.accepted >= 2 ? true : undefined, 'acks not held', 20_000);
  relay.reset();
  relay.mode('healthy');
  const after = [];
  for (let n = 0; n < 3; n++) after.push(await f.issue('Письмо после обрыва ' + n));
  const ids = [...held, ...after].map(issue => issue.id);
  const terminal = await eventually(async () => {
    const {rows} = await f.db.pool.query<{id: string; issue_id: string; state: string; attempts: number; last_error: string | null}>(
      'SELECT id,issue_id,state,attempts,last_error FROM mail_delivery WHERE issue_id=ANY($1::uuid[]) ORDER BY created_at', [ids]);
    return rows.length >= ids.length && rows.every(row => ['sent', 'uncertain', 'failed', 'skipped'].includes(row.state)) ? rows : undefined;
  }, 'not terminal', 60_000);
  const delivered = (await readMailbox(inbox)).map(mail => mail.messageId);
  const uncertain = terminal.filter(row => row.state === 'uncertain');
  assert.ok(uncertain.length >= 2, 'unacknowledged deliveries must remain uncertain');
  for (const row of terminal) {
    const isHeld = held.some(issue => issue.id === row.issue_id);
    assert.equal(row.state === 'sent' || (isHeld && row.state === 'uncertain'), true);
    assert.ok(row.attempts === 1 || (isHeld && row.state === 'sent' && row.attempts === 2));
    assert.equal(row.last_error, row.state === 'uncertain' ? 'MAIL_ACK_UNKNOWN' : null);
    assert.equal(delivered.filter(value => value === mid(row.id)).length, 1);
  }
  const res = await f.request(f.admin, '/admin/mail/queue/' + uncertain[0]!.id + '/retry', 'POST', {});
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, 'MAIL_DUPLICATE_RISK');
});

test('SMTP revision changes during DATA and messages are sent once via the new server', async t => {
  const relay = await smtpRelay(t, 'healthy');
  const f = await mailFixture(t);
  const passwordReads = countPasswordReads(t, f.app.get(SecretStore));
  const inbox = await f.recipient(f.member, {...defaultMailPreferences, timing: 'immediate'});
  await f.configureSmtp('127.0.0.1', relay.port);
  const warm = await f.issue('Разогрев старого маршрута');
  await eventually(async () => (await f.queue(warm.id)).find(job => job.state === 'sent'), 'warm message not sent');
  relay.mode('holdDataPermission');
  const before = relay.stats();
  const issues = [await f.issue('Ждёт DATA на старой сессии 1'), await f.issue('Ждёт DATA на старой сессии 2')];
  await eventually(async () => relay.stats().dataReady - before.dataReady >= 2 ? true : undefined, 'DATA not held', 30_000);
  const oldAccepted = relay.stats().accepted;
  await f.configureSmtp();
  relay.mode('healthy');
  const rows = await eventually(async () => {
    const list = (await Promise.all(issues.map(issue => f.queue(issue.id)))).flat();
    return list.length === 2 && list.every(job => job.state === 'sent') ? list : undefined;
  }, 'not resent via new settings', 60_000);
  const delivered = (await readMailbox(inbox)).map(mail => mail.messageId);
  const {rows: details} = await f.db.pool.query('SELECT id,attempts,last_error FROM mail_delivery WHERE id=ANY($1::uuid[])', [rows.map(r => r.id)]);
  assert.equal(relay.stats().accepted, oldAccepted);
  for (const row of rows) assert.equal(delivered.filter(value => value === mid(row.id)).length, 1);
  assert.deepEqual(details.map(row => [row.attempts, row.last_error]), [[2,null],[2,null]]);
  assert.equal(passwordReads(), 2, 'read SMTP password once per settings revision');
});

test('r2 restart: replica killed with acknowledgements in flight, then restarted', async t => {
  const relay = await smtpRelay(t, 'healthy');
  const replicas = new Map<ChildProcess, Promise<unknown>>();
  t.after(async () => {
    for (const child of replicas.keys()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(replicas.values());
  });
  const f = await mailFixture(t, async () => {
    const app = await createApp();
    app.get(MailWorker).onApplicationBootstrap = () => undefined;
    return app;
  });
  async function start() {
    const child = fork('test/fixtures/mail-replica.ts', {execArgv: ['--import', 'tsx']});
    replicas.set(child, once(child, 'exit'));
    const [ready] = await once(child, 'message', {signal: AbortSignal.timeout(12_000)});
    assert.equal(ready, 'ready');
    return child;
  }
  const inbox = await f.recipient(f.member, {...defaultMailPreferences, timing: 'immediate'});
  await f.configureSmtp('127.0.0.1', relay.port);
  const first = await start();
  const warm = await f.issue('Разогрев реплики');
  await eventually(async () => (await f.queue(warm.id)).find(job => job.state === 'sent'), 'warm');
  relay.mode('holdAcknowledgement');
  const held = [await f.issue('Ack потерян при падении 1'), await f.issue('Ack потерян при падении 2'), await f.issue('Ack потерян при падении 3')];
  await eventually(async () => relay.stats().accepted >= 3 ? true : undefined, 'acks', 20_000);
  first.kill('SIGKILL');
  await replicas.get(first);
  relay.reset();
  relay.mode('healthy');
  const ids = held.map(issue => issue.id);
  await f.db.pool.query("UPDATE mail_delivery SET lease_until=now() WHERE issue_id=ANY($1::uuid[]) AND state IN ('preparing','sending')", [ids]);
  await start();
  const extra = await f.issue('Новое письмо после рестарта');
  const rows = await eventually(async () => {
    const {rows: list} = await f.db.pool.query<{id: string; issue_id:string; state: string; attempts: number}>(
      'SELECT id,issue_id,state,attempts FROM mail_delivery WHERE issue_id=ANY($1::uuid[])', [[...ids, extra.id]]);
    return list.length === 4 && list.every(row => row.state !== 'queued' && row.state !== 'retry' && row.state !== 'preparing' && row.state !== 'sending') ? list : undefined;
  }, 'restart did not settle', 40_000);
  const delivered = (await readMailbox(inbox)).map(mail => mail.messageId);
  assert.ok(rows.filter(row => row.state === 'uncertain').length >= 2);
  for (const row of rows) {
    assert.equal(row.state === 'sent' || (row.issue_id !== extra.id && row.state === 'uncertain'), true);
    assert.equal(delivered.filter(value => value === mid(row.id)).length, 1);
  }
});


test('an empty configured queue backs off to one second and never reads the SMTP password', async t => {
  const f = await mailFixture(t);
  const passwordReads = countPasswordReads(t, f.app.get(SecretStore));
  const diagnostic = f.app.get(DiagnosticJobs);
  await f.configureSmtp();
  await eventually(async () => {
    const job = diagnostic.list().find(job => job.name === 'mail.delivery');
    if (!job?.lastFinishedAt || !job.nextRunAt) return;
    const wait = Date.parse(job.nextRunAt)-Date.parse(job.lastFinishedAt);
    return wait>=1000 && wait<1050 ? true : undefined;
  }, 'empty queue should reach the one-second polling interval');
  assert.equal(passwordReads(), 0);
});

test('two backlogged project owners share eight SMTP slots evenly', async t => {
  const relay = await smtpRelay(t, 'holdDataPermission');
  const f = await mailFixture(t);
  const second = await f.project('RAIL');
  const first = await f.issue('Очередь разгрузки первого проекта');
  const {rows} = await f.db.pool.query<{id:string;queue_owner:string}>(`
    INSERT INTO mail_delivery(user_id,issue_id,items)
    SELECT $1,$2,jsonb_build_array(jsonb_build_object('projectId',owner)) FROM unnest($3::uuid[]) owner
    CROSS JOIN generate_series(1,16) RETURNING id,queue_owner`,[f.member.id,first.id,[f.main.id,second.id]]);
  await f.recipient(f.member);
  await f.configureSmtp('127.0.0.1',relay.port);
  const active = async () => (await f.db.pool.query<{queue_owner:string;n:number}>(`
    SELECT queue_owner,count(*)::int AS n FROM mail_delivery WHERE id=ANY($1::uuid[]) AND state='preparing'
    GROUP BY queue_owner ORDER BY queue_owner`,[rows.map(({id}) => id)])).rows;
  const occupancy = await eventually(async () => {
    const counts = (await active()).map(({n}) => n);
    return counts.reduce((total,n) => total+n,0) === 8 ? counts : undefined;
  }, 'eight slots did not fill while acknowledgements were held', 6000);
  assert.deepEqual(occupancy, [4,4]);
});

// The dispatch indexes must keep their meaning if the subscription module redefines its lane function,
// and indexes no plan uses are not kept on the delivery table.
test('the mail queue owns its lane function and keeps only the indexes its plans use',async t => {
  const f = await mailFixture(t);
  const {rows:indexes} = await f.db.pool.query<{name:string;definition:string}>(`SELECT indexname AS name,indexdef AS definition
    FROM pg_indexes WHERE tablename='mail_delivery' AND indexname LIKE 'mail_delivery_dispatch_%' ORDER BY indexname`);
  assert.deepEqual(indexes.map(({name})=>name),['mail_delivery_dispatch_leases','mail_delivery_dispatch_ready']);
  for (const {name,definition} of indexes)
    assert.match(definition,/mail_queue_lane\(/,name+' must use the queue lane function');
  const {rows:functions} = await f.db.pool.query<{name:string}>(`SELECT proname AS name FROM pg_proc
    WHERE proname IN ('try_refresh_mail_delivery_head','refresh_mail_delivery_head','sync_mail_delivery_heads',
      'sync_updated_mail_delivery_heads','wake_mail_delivery_heads')
      AND prosrc LIKE '%mail_delivery_lane(%'`);
  assert.deepEqual(functions,[]);
  const {rows:unused} = await f.db.pool.query<{name:string}>(`SELECT indexname AS name FROM pg_indexes WHERE tablename='mail_delivery'
    AND indexname IN ('mail_delivery_lane_owner_due','mail_delivery_lane_due_owners','mail_delivery_by_owner_leased','mail_delivery_by_owner_due')`);
  assert.deepEqual(unused,[]);
});
