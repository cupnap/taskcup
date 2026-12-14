import assert from 'node:assert/strict';
import {execFile, fork, type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {defaultMailPreferences, type Issue} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {settleBackfills} from '../src/core/backfills';
import {MailWorker} from '../src/modules/mail/worker';
import {greenmailHost, readMailbox} from './fixtures/greenmail';
import {eventually, mailFixture} from './fixtures/mail-test';
import {smtpRelay} from './fixtures/smtp-relay';
import {response} from './issues-fixture';
import {createTestServer} from './harness';

test('mail claim rotates projects and personal owners, caps a stalled project and recovers leases across replicas', async t => {
  const relay = await smtpRelay(t, 'holdDataPermission');
  const replicas = new Map<ChildProcess, Promise<unknown>>();
  async function stop() {
    for (const child of replicas.keys()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(replicas.values());
    replicas.clear();
    relay.reset();
  }
  t.after(stop);
  const f = await mailFixture(t, async () => {
    const app = await createApp();
    app.get(MailWorker).onApplicationBootstrap = () => undefined;
    return app;
  });
  async function start() {
    const child = fork('test/fixtures/mail-replica.ts', {execArgv:['--import','tsx']});
    replicas.set(child, once(child,'exit'));
    const [ready] = await once(child,'message',{signal:AbortSignal.timeout(12_000)});
    assert.equal(ready,'ready');
  }
  const second = await f.project('RAIL');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')",[second.id,f.member.id]);
  const main = await f.issue('Разгрузка морских контейнеров');
  const other = await response<Issue>(await f.request(f.admin,'/projects/' + second.id + '/issues','POST',{
    title:'Приёмка груза на железнодорожной станции',assigneeId:f.member.id,
  }),201);
  await eventually(async () => {
    const {rowCount} = await f.db.pool.query(`SELECT FROM outbox_events e JOIN outbox_consumers c
      ON c.consumer='mail.enqueue' AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)
      WHERE e.type='issue.created' AND e.payload->>'issueId'=$1`,[other.id]);
    return rowCount ? true : undefined;
  },'The issue creation events were not consumed before configuring SMTP');
  const member = await f.recipient(f.member,{...defaultMailPreferences,timing:'immediate'});
  const viewer = await f.recipient(f.viewer,{...defaultMailPreferences,timing:'immediate'});
  await f.configureSmtp('127.0.0.1',relay.port);

  const now = new Date().toISOString();
  const item = (issue:Issue, projectId:string) => JSON.stringify([{kind:'updated',fields:['title'],issueId:issue.id,projectId,actorId:f.admin.id,at:now}]);
  const {rows:[baseline]} = await f.db.pool.query<{at:string}>('SELECT now()::text AS at');
  const {rows:backlog} = await f.db.pool.query<{id:string}>(`
    INSERT INTO mail_delivery(user_id,issue_id,items,available_at)
    SELECT CASE WHEN n%2=0 THEN $1::uuid ELSE $2::uuid END,$3,$4,$5::timestamptz+(n-600)*interval '1 second'
    FROM generate_series(1,12) n RETURNING id`,[f.member.id,f.viewer.id,main.id,item(main,f.main.id),baseline!.at]);
  const {rows:[independent]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO mail_delivery(user_id,issue_id,items,available_at) VALUES ($1,$2,$3,$4) RETURNING id`,
  [f.member.id,other.id,item(other,second.id),baseline!.at]);
  const {rows:personal} = await f.db.pool.query<{id:string}>(`
    INSERT INTO mail_delivery(user_id,test_to,available_at)
    SELECT $1,$2,$3::timestamptz-n*interval '1 second' FROM generate_series(1,4) n RETURNING id`,
  [f.member.id,member.email,baseline!.at]);
  const projectJobs = new Set(backlog.map(({id}) => id));
  const personalJobs = new Set(personal.map(({id}) => id));
  const ids = [...projectJobs,...personalJobs,independent!.id];
  const queued = async () => (await f.db.pool.query<{id:string;state:string;attempts:number}>(`
    SELECT id,state,attempts FROM mail_delivery WHERE id=ANY($1::uuid[]) ORDER BY lease_until,id`,[ids])).rows;
  await Promise.all([start(),start()]);
  await eventually(async () => relay.stats().dataReady >= 5 ? true : undefined,
    'Two projects and the personal queue did not get a turn');
  const inFlight = (await queued()).filter(({state}) => state === 'preparing');
  assert.ok(inFlight.some(({id}) => id === independent!.id),
    'An older project backlog took every SMTP slot while the second project was ready');
  const turns = inFlight.map(({id}) => projectJobs.has(id) ? 'backlogged project' : personalJobs.has(id) ? 'personal' : 'second project');
  assert.equal(new Set(turns.slice(0,3)).size,3,turns.join(', '));
  assert.equal(turns.slice(0,5).filter(turn => turn === 'backlogged project').length,2);
  assert.equal(turns.slice(0,5).filter(turn => turn === 'personal').length,2);
  t.diagnostic(turns.join(', '));

  await stop();
  await f.db.pool.query("UPDATE mail_delivery SET lease_until=now() WHERE id=ANY($1::uuid[]) AND state='preparing'",[ids]);
  relay.mode('healthy');
  await start();
  await eventually(async () => (await queued()).every(({state}) => state === 'sent') ? true : undefined,
    'Queued and recovered messages did not drain after SMTP became available',25_000);
  const attempts = new Map((await queued()).map(({id,attempts})=>[id,attempts]));
  for (const {id} of inFlight) assert.equal(attempts.get(id),2);
  const messages = [...await readMailbox(member),...await readMailbox(viewer)];
  const delivered = messages.map(({messageId}) => messageId);
  for (const id of ids) assert.equal(delivered.filter(value => value === '<taskcup.'+id+'@taskcup.invalid>').length,1);
});

test('mail queue upgrade assigns legacy issue and personal deliveries while preserving their state and payload', async t => {
  let snapshot: unknown[] = [];
  const f = await createTestServer(async () => {
    const legacy = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      await promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'../src/seed.ts')],{
        env:{...process.env,DEMO_ADMIN_PASSWORD:'test-admin-password',DEMO_USER_PASSWORD:'test-user-password'},
      });
      const {rows:[issue]} = await legacy.query<{id:string;project_id:string;author_id:string}>(`
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
        SELECT p.id,1,t.id,s.id,r.id,'Проверить маркировку контейнеров',p.lead_id
        FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='MOB'
        RETURNING id,project_id,author_id`);
      assert.ok(issue);
      await legacy.query(`
        INSERT INTO mail_delivery(user_id,issue_id,items,state,digest)
        VALUES ($1,$2,'[]','queued',false),($1,NULL,$3,'retry',true),($1,$2,'[]','failed',false)`,
      [issue.author_id,issue.id,JSON.stringify([{kind:'created',projectId:issue.project_id,issueId:issue.id}])]);
      snapshot = (await legacy.query('SELECT to_jsonb(d) AS item FROM mail_delivery d ORDER BY id')).rows;
    } finally {
      await legacy.end();
    }
    return createApp();
  },undefined,'3470');
  t.after(f.close);
  // The owners of waiting mail are filled in the background, after the migration.
  await settleBackfills(f.db.pool);
  const after = await f.db.pool.query("SELECT to_jsonb(d)-'queue_owner' AS item FROM mail_delivery d ORDER BY id");
  assert.deepEqual(after.rows,snapshot);
  const {rows} = await f.db.pool.query<{id:string; state:string; queue_owner:string|null; expected:string|null}>(`
    SELECT d.id,d.state,d.queue_owner,
      CASE d.state WHEN 'queued' THEN 'project:'||i.project_id WHEN 'retry' THEN 'user:'||d.user_id END AS expected
    FROM mail_delivery d LEFT JOIN issues i ON i.id=d.issue_id ORDER BY d.state`);
  assert.deepEqual(rows.map(({state}) => state),['failed','queued','retry']);
  for (const {queue_owner,expected} of rows) assert.equal(queue_owner,expected);
  const {rows:[retried]} = await f.db.pool.query<{queue_owner:string}>(`
    UPDATE mail_delivery d SET state='retry' WHERE id=$1 RETURNING queue_owner`,[rows[0]!.id]);
  assert.equal(retried?.queue_owner,rows[1]!.queue_owner);
});


test('SMTP reuses an acknowledged session, then reopens on SMTP revision change and honors revoked outbound access',async t=>{
  const relay = await smtpRelay(t,'healthy');
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member,{...defaultMailPreferences,timing:'immediate'});
  await f.configureSmtp('127.0.0.1',relay.port);
  async function deliver(title: string) {
    const issue = await f.issue(title);
    await eventually(async () => (await f.queue(issue.id)).find(job => job.state === 'sent'),'Expected ' + issue.key + ' to be sent');
  }
  await deliver('Разрешено перевезти холодильный контейнер');
  await deliver('Подтверждена разгрузка во второй очереди');
  assert.equal(relay.stats().connections,1,'The second acknowledged delivery should reuse the successful SMTP session');
  assert.equal(relay.stats().accepted,2);

  await f.configureSmtp('127.0.0.1',relay.port);
  await deliver('Обновлены настройки отправки для вечерней смены');
  assert.equal(relay.stats().connections,2,'A new SMTP revision should open its own connection');
  assert.equal(relay.stats().accepted,3);

  process.env.OUTBOUND_ALLOWLIST = greenmailHost;
  const blocked = await f.issue('Проверка отзыва доступа к настроенному отправителю');
  const paused = await eventually(async () => {
    const {rows:[job]} = await f.db.pool.query<{state:string;error:string}>(`
      SELECT state,last_error AS error FROM mail_delivery WHERE issue_id=$1`,[blocked.id]);
    return job?.state==='retry' ? job : undefined;
  },'The new outbound policy should prevent sending even on an already opened connection');
  assert.equal(paused.error,'SMTP_CONFIGURATION');
  assert.equal(relay.stats().connections,2);
  assert.equal(relay.stats().accepted,3);

  process.env.OUTBOUND_ALLOWLIST = greenmailHost + ',127.0.0.1';
  await f.configureSmtp('127.0.0.1',relay.port);
  await f.db.pool.query("UPDATE mail_delivery SET available_at=now() WHERE issue_id=$1 AND state='retry'",[blocked.id]);
  await eventually(async () => (await f.queue(blocked.id)).find(job => job.state==='sent'),'The restored route should send the queued mail');
  assert.equal(relay.stats().connections,3);
  assert.equal(relay.stats().accepted,4);
  assert.equal((await readMailbox(inbox)).length,4);
});
