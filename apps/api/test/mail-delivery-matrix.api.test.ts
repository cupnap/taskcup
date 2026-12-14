import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {defaultMailPreferences, type Issue} from '@taskcup/shared';
import {claimMailDelivery} from '../src/modules/mail/delivery-claims';
import {readMailbox} from './fixtures/greenmail';
import {eventually, mailFixture} from './fixtures/mail-test';
import {mailReplicaFixture} from './fixtures/mail-replicas';
import {requestPriorityMail, seedDigestBacklog, verifiedPriorityRecipient} from './fixtures/mail-priority';
import {slowRelay} from './fixtures/slow-relay';
import {smtpRelay} from './fixtures/smtp-relay';
import {response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;
const mid = (id: string) => '<taskcup.' + id + '@taskcup.invalid>';
const limitsUrl = '/admin/mail/queue/limits';
const finished = ['sent', 'failed', 'uncertain', 'skipped'];

async function recordClaimOrder(f: Fixture) {
  await f.db.pool.query(`
    CREATE TABLE mail_test_claim_order (sequence bigint GENERATED ALWAYS AS IDENTITY, id uuid);
    CREATE FUNCTION record_mail_test_claim_order() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO mail_test_claim_order(id) VALUES(NEW.id); RETURN NULL; END
    $$;
    CREATE TRIGGER record_mail_test_claim_order AFTER UPDATE OF attempts ON mail_delivery FOR EACH ROW
    WHEN (NEW.attempts>OLD.attempts) EXECUTE FUNCTION record_mail_test_claim_order();
  `);
}

// A second project where the recipient is a member, so its letters belong to another owner.
async function issueInProject(f: Fixture, key: string, title: string) {
  const project = await f.project(key);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [project.id, f.member.id]);
  return response<Issue>(await f.request(f.admin, '/projects/' + project.id + '/issues', 'POST', {title, assigneeId: f.member.id}), 201);
}

const notifications = (f: Fixture, issueId: string, projectId: string, count: number) => f.db.pool.query<{id: string}>(
  `INSERT INTO mail_delivery(user_id,issue_id,items,available_at)
   SELECT $1,$2,jsonb_build_array(jsonb_build_object('kind','updated','fields',ARRAY['title'],'issueId',$2::uuid,
     'projectId',$3::uuid,'actorId',$4::uuid,'at',now())),now()-interval '1 second' FROM generate_series(1,$5) RETURNING id`,
  [f.member.id, issueId, projectId, f.admin.id, count]);

test('SMTP is down, the admin narrows and then widens the window, and every letter is sent once', async t => {
  const relay = await smtpRelay(t, 'unavailable');
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member, {...defaultMailPreferences, timing: 'immediate'});
  const issue = await f.issue('Отказ SMTP и смена лимитов');
  await delay(1500);
  await f.configureSmtp('127.0.0.1', relay.port);
  const ids = (await notifications(f, issue.id, f.main.id, 12)).rows.map(({id}) => id);
  await eventually(async () => (await f.db.pool.query('SELECT FROM mail_smtp WHERE retry_after>now()')).rowCount ? true : undefined,
    'SMTP outage did not pause the queue', 30_000);
  const current = await response<{version: number}>(await f.request(f.admin, limitsUrl), 200);
  await response(await f.request(f.admin, limitsUrl, 'PATCH', {...current, ownerInFlight: 1, workerBatch: 2, subscriptionPending: 32}), 200);
  relay.mode('holdDataPermission');
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await f.db.pool.query("UPDATE mail_delivery SET available_at=now()-interval '1 second' WHERE id=ANY($1::uuid[]) AND state='retry'", [ids]);
  const active = async () => (await f.db.pool.query<{n: number}>(
    "SELECT count(*)::int AS n FROM mail_delivery WHERE id=ANY($1::uuid[]) AND state IN ('preparing','sending')", [ids])).rows[0]!.n;
  await eventually(async () => await active() >= 2 ? true : undefined, 'narrow window did not fill', 20_000);
  await delay(1500);
  const narrowPeak = await active();
  const narrowed = await response<{version: number}>(await f.request(f.admin, limitsUrl), 200);
  await response(await f.request(f.admin, limitsUrl, 'PATCH', {...narrowed, ownerInFlight: 1, workerBatch: 5, subscriptionPending: 32}), 200);
  await eventually(async () => await active() >= 5 ? true : undefined, 'the wider window was not adopted', 20_000);
  await delay(1000);
  const widePeak = await active();
  relay.mode('healthy');
  const done = await eventually(async () => {
    const {rows} = await f.db.pool.query<{id: string; state: string}>('SELECT id,state FROM mail_delivery WHERE id=ANY($1::uuid[])', [ids]);
    return rows.every(row => finished.includes(row.state)) ? rows : undefined;
  }, 'the queue did not drain after recovery', 60_000);
  const delivered = (await readMailbox(inbox)).map(mail => mail.messageId);
  assert.equal(narrowPeak, 2);
  assert.equal(widePeak, 5);
  assert.deepEqual(done.map(row => row.state), done.map(() => 'sent'));
  for (const row of done) assert.equal(delivered.filter(value => value === mid(row.id)).length, 1);
});

test('an account blocked while its letter waits for DATA permission receives nothing', async t => {
  const relay = await smtpRelay(t, 'holdDataPermission');
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member, {...defaultMailPreferences, timing: 'immediate'});
  await f.configureSmtp('127.0.0.1', relay.port);
  const issue = await f.issue('Письмо заблокированному');
  await eventually(async () => relay.stats().dataReady >= 1 ? true : undefined, 'DATA was not held', 30_000);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
  relay.mode('healthy');
  const rows = await eventually(async () => {
    const list = await f.queue(issue.id);
    return list.length && list.every(job => finished.includes(job.state)) ? list : undefined;
  }, 'the letter did not settle', 30_000);
  await delay(500);
  assert.deepEqual(rows.map(job => job.state), rows.map(() => 'skipped'));
  assert.equal((await readMailbox(inbox)).length, 0);
});

// The automation worker pauses a rule and queues the owner's notice in a REPEATABLE READ transaction.
test('a REPEATABLE READ writer queues mail for an owner whose head moved after its snapshot', async t => {
  const f = await mailFixture(t);
  await delay(1500);
  const insert = (client: {query: Fixture['db']['pool']['query']}, ago: string) => client.query<{id: string}>(
    `INSERT INTO mail_delivery(user_id,test_to,available_at) VALUES ($1,'Склад Север <sever@taskcup.test>',now()-$2::interval) RETURNING id`,
    [f.member.id, ago]);
  const first = (await insert(f.db.pool, '5 seconds')).rows[0]!.id;
  const second = (await insert(f.db.pool, '4 seconds')).rows[0]!.id;
  const writer = await f.db.pool.connect();
  let third = '';
  try {
    await writer.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await writer.query('SELECT count(*) FROM mail_delivery');
    assert.equal((await f.db.transaction(({client}) => claimMailDelivery<{id: string}>(client)))?.id, first);
    third = (await insert(writer, '0 seconds')).rows[0]!.id;
    await writer.query('COMMIT');
  } catch (error) {
    await writer.query('ROLLBACK');
    throw error;
  } finally { writer.release(); }
  const claims = [];
  for (let n = 0; n < 3; n++) claims.push((await f.db.transaction(({client}) => claimMailDelivery<{id: string}>(client)))?.id);
  assert.deepEqual(claims, [second, third, undefined]);
  assert.equal((await f.db.pool.query('SELECT FROM mail_delivery_head_refreshes')).rowCount, 0);
});

test('a SERIALIZABLE writer cancelling the head letter leaves the owner dispatchable', async t => {
  const f = await mailFixture(t);
  const {rows: [head, next]} = await f.db.pool.query<{id: string}>(`INSERT INTO mail_delivery(user_id,test_to,available_at)
    VALUES ($1,'sever@taskcup.test',now()-interval '3 seconds'),($1,'sever@taskcup.test',now()-interval '2 seconds') RETURNING id`,
  [f.member.id]);
  const writer = await f.db.pool.connect();
  try {
    await writer.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await writer.query("UPDATE mail_delivery SET state='skipped',completed_at=now() WHERE id=$1", [head!.id]);
    await writer.query('COMMIT');
  } finally { writer.release(); }
  assert.equal((await f.db.transaction(({client}) => claimMailDelivery<{id: string}>(client)))?.id, next!.id);
});

test('two replicas, a live subscription fan-out and a password reset during the flood', {timeout: 240_000}, async t => {
  const relay = await slowRelay(t, 40);
  const {f, start} = await mailReplicaFixture(t);
  const {email} = await verifiedPriorityRecipient(f);
  const limits = await response<{version: number}>(await f.request(f.admin, limitsUrl), 200);
  await response(await f.request(f.admin, limitsUrl, 'PATCH', {...limits, ownerInFlight: 2, workerBatch: 8, subscriptionPending: 5000}), 200);
  await seedDigestBacklog(f, 3, 300);
  const {rows: [subscription]} = await f.db.pool.query<{id: string; owner_id: string}>(
    'SELECT id,owner_id FROM query_filter_subscriptions ORDER BY owner_id LIMIT 1');
  await recordClaimOrder(f);
  await f.configureSmtp('127.0.0.1', relay.port);
  await Promise.all([start(), start()]);
  let stop = false;
  const errors: string[] = [];
  const fanout = (async () => {
    while (!stop) {
      const client = await f.db.pool.connect();
      try {
        await client.query('BEGIN');
        for (let n = 0; n < 16; n++) {
          const {rows: [run]} = await client.query<{id: string}>(`INSERT INTO query_filter_subscription_runs(subscription_id,version,fanout_complete)
            VALUES ($1,1,true) RETURNING id`, [subscription!.id]);
          await client.query(`INSERT INTO mail_delivery(user_id,notice_template,notice_reference,notice_verified_at,notice_owner_id)
            SELECT $1,'query.filter-subscription',$2,(SELECT verified_at FROM mail_verified_addresses WHERE user_id=$1),$3`,
          [f.member.id, run!.id, subscription!.owner_id]);
        }
        await client.query('COMMIT');
      } catch (error) {
        errors.push((error as Error).message);
        await client.query('ROLLBACK').catch(() => undefined);
      } finally { client.release(); }
      await delay(5);
    }
  })();
  await eventually(async () => relay.stats.accepted >= 150 ? true : undefined, 'the flood did not start', 60_000);
  const requested = performance.now();
  await requestPriorityMail(f, 'password reset', email);
  await eventually(async () => (await f.db.pool.query(`SELECT FROM mail_delivery
    WHERE user_id=$1 AND security_kind='password-reset' AND state='sent'`, [f.member.id])).rowCount ? true : undefined, 'reset not sent', 60_000);
  const resetMs = performance.now() - requested;
  stop = true;
  await fanout;
  await eventually(async () => (await f.db.pool.query(
    "SELECT FROM mail_delivery WHERE state IN ('queued','retry','preparing','sending') AND available_at<'infinity'")).rowCount ? undefined : true,
  'the flood did not drain', 180_000);
  await delay(1000);
  const {rows: [summary]} = await f.db.pool.query<{sent: number}>("SELECT count(*) FILTER (WHERE state='sent')::int AS sent FROM mail_delivery");
  const {rows: twice} = await f.db.pool.query('SELECT id FROM mail_test_claim_order GROUP BY id HAVING count(*)>1');
  const {rows: [heads]} = await f.db.pool.query<{due: number}>(
    'SELECT count(*) FILTER (WHERE due OR ready_at IS NOT NULL)::int AS due FROM mail_delivery_queue_heads');
  t.diagnostic(`reset after ${Math.round(resetMs)} ms, sent ${summary!.sent}, relay accepted ${relay.stats.accepted}`);
  assert.deepEqual(errors, []);
  assert.ok(resetMs < 5000, 'reset took ' + Math.round(resetMs) + ' ms');
  assert.equal(twice.length, 0);
  assert.equal(relay.stats.accepted, summary!.sent);
  assert.equal(heads!.due, 0);
});

test('a replica dies holding its window; the survivor and lease recovery send every letter once', {timeout: 240_000}, async t => {
  const relay = await smtpRelay(t, 'holdDataPermission');
  const {f, start, exited} = await mailReplicaFixture(t);
  const inbox = await f.recipient(f.member, {...defaultMailPreferences, timing: 'immediate'});
  const issues = [await f.issue('Перезапуск посреди порции'), await issueInProject(f, 'RAIL', 'Перецепка вагонов на сортировке')];
  const ids = (await Promise.all(issues.map(issue => notifications(f, issue.id, issue.projectId, 10))))
    .flatMap(({rows}) => rows.map(({id}) => id));
  await f.configureSmtp('127.0.0.1', relay.port);
  const doomed = await start();
  await start();
  const held = async () => (await f.db.pool.query<{n: number}>(
    "SELECT count(*)::int AS n FROM mail_delivery WHERE id=ANY($1::uuid[]) AND state='preparing'", [ids])).rows[0]!.n;
  await eventually(async () => await held() >= 16 ? true : undefined, 'the windows did not fill', 30_000);
  doomed.kill('SIGKILL');
  await exited(doomed);
  relay.mode('healthy');
  const terminal = await eventually(async () => {
    const {rows} = await f.db.pool.query<{id: string; state: string}>('SELECT id,state FROM mail_delivery WHERE id=ANY($1::uuid[])', [ids]);
    return rows.every(row => finished.includes(row.state)) ? rows : undefined;
  }, 'the letters did not finish', 150_000);
  const delivered = (await readMailbox(inbox)).map(mail => mail.messageId);
  assert.deepEqual(terminal.map(row => row.state), terminal.map(() => 'sent'));
  for (const row of terminal) assert.equal(delivered.filter(value => value === mid(row.id)).length, 1);
});

// A dead replica's leases expire while a concurrent enqueue keeps the next head locked.
test('a replica dies while another owner\'s head is row-locked; both owners finish once', {timeout: 240_000}, async t => {
  const relay = await smtpRelay(t, 'holdDataPermission');
  const {f, start, exited} = await mailReplicaFixture(t);
  const limits = await response<{version: number}>(await f.request(f.admin, limitsUrl), 200);
  await response(await f.request(f.admin, limitsUrl, 'PATCH', {...limits, ownerInFlight: 2, workerBatch: 2, subscriptionPending: 32}), 200);
  const inbox = await f.recipient(f.member, {...defaultMailPreferences, timing: 'immediate'});
  const dockIssue = await issueInProject(f, 'DOCK', 'Пломбы на причале № 4');
  const issues = [await f.issue('Приёмка контейнеров'), dockIssue];
  const queued = await Promise.all(issues.map(issue => notifications(f, issue.id, issue.projectId, 6)));
  const ids = queued.flatMap(({rows}) => rows.map(({id}) => id));
  await f.configureSmtp('127.0.0.1', relay.port);
  const doomed = await start();
  await eventually(async () => relay.stats().dataReady >= 2 ? true : undefined, 'the first window did not reach SMTP', 30_000);
  const {rows: [head]} = await f.db.pool.query<{delivery_id: string}>(`SELECT delivery_id FROM mail_delivery_queue_heads
    WHERE queue_owner=$1 AND due`, ['project:' + dockIssue.projectId]);
  // Released inside the test: after hooks close the pool first and would wait for this client.
  const holder = await f.db.pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT FROM mail_delivery WHERE id=$1 FOR UPDATE', [head!.delivery_id]);
    doomed.kill('SIGKILL');
    await exited(doomed);
    relay.mode('healthy');
    await start();
    await eventually(async () => (await f.db.pool.query(
      "SELECT FROM mail_delivery WHERE id=ANY($1::uuid[]) AND state='sent' AND id<>$2", [ids, head!.delivery_id])).rowCount! >= 6 ? true : undefined,
    'the survivor stopped behind the locked head', 120_000);
    await holder.query('COMMIT');
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
  const terminal = await eventually(async () => {
    const {rows} = await f.db.pool.query<{id: string; state: string}>('SELECT id,state FROM mail_delivery WHERE id=ANY($1::uuid[])', [ids]);
    return rows.every(row => finished.includes(row.state)) ? rows : undefined;
  }, 'the letters did not finish', 150_000);
  const delivered = (await readMailbox(inbox)).map(mail => mail.messageId);
  assert.deepEqual(terminal.map(row => row.state), terminal.map(() => 'sent'));
  for (const row of terminal) assert.equal(delivered.filter(value => value === mid(row.id)).length, 1);
});

const recipients = async (f: Fixture, count: number) => (await f.db.pool.query<{id: string}>(
  `INSERT INTO users(email,name,language,time_zone)
   SELECT 'ochered-'||n||'-'||gen_random_uuid()||'@taskcup.test','Очередь '||n,'ru','Europe/Athens'
   FROM generate_series(1,$1) n RETURNING id`, [count])).rows.map(({id}) => id);
const letter = async (client: {query: Fixture['db']['pool']['query']}, user: string, at = "now()-interval '1 second'") =>
  (await client.query<{id: string}>(
    `INSERT INTO mail_delivery(user_id,test_to,available_at) VALUES ($1,'Склад <sklad@taskcup.test>',${at}) RETURNING id`, [user],
  )).rows[0]!.id;
// As MailWorker.tick: an autocommit connection without a conflict retry.
async function workerClaim(f: Fixture) {
  const connection = await f.db.pool.connect();
  try { return await claimMailDelivery<{id: string}>(connection); } finally { connection.release(); }
}

test('owners that become due one after another do not starve the owner that waits longest', async t => {
  const f = await mailFixture(t);
  const [waiting, ...arrivals] = await recipients(f, 7);
  const first = await letter(f.db.pool, waiting!);
  const claims: string[] = [];
  for (const user of arrivals) {
    await letter(f.db.pool, user);
    claims.push((await workerClaim(f))!.id);
  }
  assert.ok(claims.slice(0, 2).includes(first), 'the waiting owner was overtaken by every arrival: ' + claims.indexOf(first));
});

test('a writer holding one owner\'s head does not stall dispatch for the other owners', async t => {
  const f = await mailFixture(t);
  const [other, busy] = await recipients(f, 2);
  const otherLetter = await letter(f.db.pool, other!);
  await letter(f.db.pool, busy!);
  const writer = await f.db.pool.connect();
  let pending: Promise<unknown> = Promise.resolve();
  try {
    await writer.query('BEGIN');
    await letter(writer, busy!, "now()+interval '1 hour'");
    pending = workerClaim(f);
    const outcome = await Promise.race([pending, delay(1000).then(() => 'blocked' as const)]);
    assert.notEqual(outcome, 'blocked', 'the claim waited on another owner\'s writer');
    assert.equal((outcome as {id: string} | undefined)?.id, otherLetter);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
    await pending.catch(() => undefined);
  }
});

// Enqueue appends to a grouped letter (LATERAL ... FOR UPDATE) after an earlier statement touched the owner's head.
test('a writer that locks a due letter after touching its owner does not deadlock with a claim', async t => {
  const f = await mailFixture(t);
  const [owner] = await recipients(f, 1);
  const due = await letter(f.db.pool, owner!);
  const writer = await f.db.pool.connect();
  let locked: (Error & {code?: string}) | undefined;
  let settled: {job: {id: string} | undefined} | {error: Error};
  try {
    await writer.query('BEGIN');
    await letter(writer, owner!, "now()+interval '1 hour'");
    const pending = workerClaim(f).then(job => ({job}), (error: Error) => ({error}));
    await delay(300);
    locked = await writer.query('SELECT FROM mail_delivery WHERE id=$1 FOR UPDATE', [due])
      .then(() => undefined, (error: Error & {code?: string}) => error);
    await writer.query(locked ? 'ROLLBACK' : 'COMMIT');
    settled = await pending;
  } finally { writer.release(); }
  assert.equal(locked, undefined);
  assert.ok('job' in settled, JSON.stringify(settled));
  assert.equal(settled.job, undefined, 'the only owner is held by the writer, so the claim skips it');
  assert.equal((await workerClaim(f))?.id, due);
});
