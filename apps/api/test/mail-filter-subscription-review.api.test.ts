import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {defaultMailPreferences,type FilterSubscription,type OwnedFilterSubscription,type ProjectNotificationScheme} from '@taskcup/shared';
import {editBulk,holdSmtp,seedBulkIssues,waitForBulkMail} from './fixtures/mail-bulk';
import {claimMailDelivery} from '../src/modules/mail/delivery-claims';
import {readMailbox} from './fixtures/greenmail';
import {requestPriorityMail,seedDigestBacklog,verifiedPriorityRecipient} from './fixtures/mail-priority';
import {eventually,mailFixture} from './fixtures/mail-test';
import {response} from './issues-fixture';
import {type Fixture, releaseSmtp, queuedReset, waitForReset} from './mail-filter-reset-fixture';

const draft = {schedule:{kind:'daily',time:'08:00',timeZone:'Europe/Athens'},onlyWhenResults:false};
const site = 'https://taskcup.example.test';
const subject = 'Накладные смены';

function unsubscribeLink(mail:Awaited<ReturnType<typeof readMailbox>>[number]) {
  const link = /<(https:[^>]+)>/.exec(mail.headerLines.find(({key})=>key==='list-unsubscribe')?.line ?? '')?.[1];
  assert.ok(link,'digest has no signed one-click unsubscribe link');
  return link;
}

function oneClick(base:string,link:string) {
  return fetch(base+new URL(link).pathname.replace(/^\/api/,''),{
    method:'POST',body:new URLSearchParams({'List-Unsubscribe':'One-Click'}),
  });
}

async function digestFixture(t:TestContext) {
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member,{...defaultMailPreferences,format:'text'});
  await f.db.pool.query(`UPDATE admin_site_settings SET settings=jsonb_set(settings,'{baseUrl}',to_jsonb($1::text))`,[site]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.member.id]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_groups(name) VALUES ('Диспетчеры смены') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2),($1,$3)',[group!.id,f.admin.id,f.member.id]);
  const {id:filterId} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:subject,q:'project = SHIP',share:{kind:'all'},
  }),201);
  const root = '/query/filters/'+filterId+'/subscriptions';
  async function create() {
    const sub = await response<{id:string;version:number}>(await f.request(f.admin,root,'POST',{
      ...draft,recipient:{kind:'group',id:group!.id},
    }),201);
    await response(await f.request(f.admin,root+'/'+sub.id+'/run','POST',{version:sub.version}),202);
    return sub;
  }
  const first = await create();
  await f.configureSmtp();
  const mail = await eventually(async () => (await readMailbox(inbox)).find(m => m.subject?.includes(subject)),'no digest');
  return {...f,inbox,mail,first,create};
}

test('filter digest uses the personal text format and links to subscription settings',async t => {
  const {mail} = await digestFixture(t);
  assert.equal(!!mail.html,false);
  assert.ok(mail.text?.includes(site+'/search/subscriptions'));
});

test('group opt-out is scoped to one subscription and is respected by queued and future deliveries',async t => {
  const f = await digestFixture(t);
  const {inbox,mail,first} = f;
  const unsubscribe = unsubscribeLink(mail);
  assert.match(mail.headerLines.find(({key})=>key==='list-unsubscribe-post')?.line ?? '',
    /^List-Unsubscribe-Post:\s*List-Unsubscribe=One-Click$/i);
  const optOut = (link:string) => oneClick(f.base,link);
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '1 hour'");
  const due = () => f.db.pool.query(`UPDATE query_filter_subscriptions
    SET last_run_at=now()-interval '1 day',next_run_at=now()-interval '1 second' WHERE id=$1`,[first.id]);
  await due();
  const job = await eventually(async () => (await f.db.pool.query<{id:string}>(`SELECT d.id FROM mail_delivery d
    JOIN query_filter_subscription_runs r ON d.notice_reference=r.id::text
    WHERE r.subscription_id=$1 AND d.state='queued' AND d.user_id=$2`,[first.id,f.member.id])).rows[0],'no queued retry digest');
  assert.equal((await optOut(unsubscribe+'bad')).status,404);
  assert.equal((await optOut(unsubscribe)).status,204);
  assert.equal((await optOut(unsubscribe)).status,204);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await eventually(async () => (await f.db.pool.query("SELECT FROM mail_delivery WHERE id=$1 AND state='skipped'",[job.id])).rowCount===1 || undefined,
    'queued delivery was not suppressed on SMTP recovery');
  await due();
  await eventually(async () => (await f.db.pool.query(`SELECT FROM query_filter_subscription_runs
    WHERE subscription_id=$1 GROUP BY subscription_id HAVING count(*)>=3 AND bool_and(fanout_complete)`,[first.id])).rowCount===1 || undefined,
  'no future run after opting out');
  assert.equal((await f.db.pool.query(`SELECT FROM mail_delivery d JOIN query_filter_subscription_runs r
    ON d.notice_reference=r.id::text WHERE r.subscription_id=$1 AND d.user_id=$2`,[first.id,f.member.id])).rowCount,2);
  assert.equal((await readMailbox(inbox)).filter(m=>m.subject?.includes(subject)).length,1);
  await f.create();
  await eventually(async () => (await readMailbox(inbox)).filter(m=>m.subject?.includes(subject)).length===2 || undefined,'second subscription disabled');
  const received = '/query/subscriptions/received';
  const page = await response<{items:{id:string;optedOut:boolean}[]}>(await f.request(f.member,received),200);
  assert.equal(page.items.find(item=>item.id===first.id)?.optedOut,true);
  await response(await f.request(f.member,received+'/'+first.id+'/opt-out','DELETE'),204);
  await due();
  await eventually(async () => (await readMailbox(inbox)).filter(m=>m.subject?.includes(subject)).length===3 || undefined,
    'restored group delivery did not reach the recipient');
});

test('S4: one-click unsubscribe, owner resume and a due run preserve the subscription state and delivery',async t => {
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member);
  await f.db.pool.query(`UPDATE admin_site_settings SET settings=jsonb_set(settings,'{baseUrl}',to_jsonb($1::text))`,[site]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.member.id]);
  const {id:filterId} = await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{
    name:'Личная сводка склада',q:'project = SHIP',
  }),201);
  const root = '/query/filters/'+filterId+'/subscriptions';
  const sub = await response<FilterSubscription>(await f.request(f.member,root,'POST',{
    ...draft,recipient:{kind:'personal'},schedule:{kind:'cron',timeZone:'Europe/Athens',expression:'0 0 12 1 JAN ? 2090'},
  }),201);
  const path = root+'/'+sub.id;
  await response(await f.request(f.member,path+'/run','POST',{version:sub.version}),202);
  await f.configureSmtp();
  const digests = async () => (await readMailbox(inbox)).filter(m=>m.subject?.includes('Личная сводка склада'));
  const mail = await eventually(async () => (await digests())[0],'no personal digest');
  const link = unsubscribeLink(mail);
  const due = () => f.db.pool.query(`UPDATE query_filter_subscriptions
    SET last_run_at=now()-interval '1 day',next_run_at=now()-interval '1 second'
    WHERE id=$1 AND next_run_at IS NOT NULL`,[sub.id]);
  await holdSmtp(f);
  const [unsubscribed] = await Promise.all([oneClick(f.base,link),due()]);
  assert.equal(unsubscribed.status,204);
  const detail = await response<FilterSubscription>(await f.request(f.member,path),200);
  const list = await response<{items:OwnedFilterSubscription[]}>(await f.request(f.member,'/query/subscriptions'),200);
  for (const paused of [detail,list.items.find(item=>item.id===sub.id)]) {
    assert.equal(paused?.pauseReason,'unsubscribed');
    assert.equal(paused?.nextRunAt,null);
    assert.equal(paused?.version,sub.version+1);
  }
  await response(await f.request(f.member,path+'/run','POST',{version:detail.version}),409);
  const [resumed,duplicate] = await Promise.all([
    response<FilterSubscription>(await f.request(f.member,path+'/resume','POST',{version:detail.version}),200),
    oneClick(f.base,link),
    due(),
  ]);
  assert.equal(duplicate.status,204);
  assert.equal(resumed.pauseReason,null);
  assert.ok(resumed.nextRunAt);
  const current = await response<FilterSubscription>(await f.request(f.member,path),200);
  const {rows:[stored]} = await f.db.pool.query<{pause:string|null;next:Date|null;version:number}>(
    'SELECT pause_reason AS pause,next_run_at AS next,version FROM query_filter_subscriptions WHERE id=$1',[sub.id]);
  assert.equal(current.pauseReason,stored?.pause);
  assert.equal(current.nextRunAt===null,stored?.next===null);
  assert.equal(current.version,stored?.version);
  assert.equal((await digests()).length,1);
  if (current.pauseReason==='unsubscribed')
    await response(await f.request(f.member,path+'/resume','POST',{version:current.version}),200);
  await due();
  await releaseSmtp(f);
  await eventually(async () => {
    const {rowCount} = await f.db.pool.query(`SELECT FROM query_filter_subscription_runs r
      LEFT JOIN mail_delivery d ON d.notice_template='query.filter-subscription' AND d.notice_reference=r.id::text
      WHERE r.subscription_id=$1 AND (NOT r.fanout_complete OR d.state IN ('queued','retry','preparing','sending'))`,[sub.id]);
    return rowCount===0 && (await digests()).length>=2 || undefined;
  },'resumed personal digest did not finish delivery');
  assert.equal((await digests()).length,2);
});

for (const kind of ['issue notification','password reset'] as const) test(kind+' is dispatched ahead of 60 digest owners at quota',async t => {
  const f = await mailFixture(t);
  const inbox = await verifiedPriorityRecipient(f);
  await f.configureSmtp();
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '1 hour'");
  await seedDigestBacklog(f,60,32);
  const predicate = kind==='password reset' ? "security_kind='password-reset'" : 'issue_id IS NOT NULL';
  await requestPriorityMail(f,kind,inbox.email);
  const target = await eventually(async () => (await f.db.pool.query<{id:string}>(
    `SELECT id FROM mail_delivery WHERE user_id=$1 AND ${predicate}`,[f.member.id])).rows[0],'transactional mail did not queue');
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  const sent = await eventually(async () => (await f.db.pool.query<{before:number;state:string}>(`SELECT urgent.state,
    (SELECT count(*)::int FROM mail_delivery d WHERE d.notice_owner_id IS NOT NULL
      AND d.completed_at<coalesce(urgent.completed_at,clock_timestamp())) AS before
    FROM mail_delivery urgent WHERE id=$1 AND (state='sent' OR
      (SELECT count(*) FROM mail_delivery d WHERE d.notice_owner_id IS NOT NULL AND d.attempts>0)>=16)`,
    [target.id])).rows[0],'transactional mail did not send',20_000);
  assert.equal(sent.state,'sent','transactional mail was not dispatched among the first 16 jobs');
  assert.ok(sent.before<16,`transactional mail waited behind ${sent.before} digests`);
});

test('an older digest backlog yields to another digest owner after at most one claim',async t => {
  const f = await mailFixture(t);
  await verifiedPriorityRecipient(f);
  const [first,second] = await seedDigestBacklog(f,2,32);
  await f.db.pool.query("UPDATE mail_delivery SET available_at=now()-interval '1 hour' WHERE notice_owner_id=$1",[first]);
  await f.db.pool.query(`
    CREATE TABLE mail_test_claims (sequence bigint GENERATED ALWAYS AS IDENTITY, owner_id uuid);
    CREATE FUNCTION record_mail_test_claim() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO mail_test_claims(owner_id) VALUES(NEW.notice_owner_id); RETURN NULL; END
    $$;
    CREATE TRIGGER record_mail_test_claim AFTER UPDATE OF attempts ON mail_delivery FOR EACH ROW
    WHEN (NEW.attempts>OLD.attempts AND NEW.notice_owner_id IS NOT NULL) EXECUTE FUNCTION record_mail_test_claim();
  `);
  await f.configureSmtp();
  const owners = await eventually(async () => {
    const {rows} = await f.db.pool.query<{owner_id:string}>('SELECT owner_id FROM mail_test_claims ORDER BY sequence LIMIT 2');
    return rows.length===2 ? rows.map(row=>row.owner_id) : undefined;
  },'the first two digests were not claimed');
  assert.deepEqual(owners.sort(),[first,second].sort());
});

test('retrying a failed delivery from before the upgrade registers its owner again',async t => {
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member);
  await f.configureSmtp();
  const {rows:[job]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO mail_delivery(user_id,test_to,state,completed_at)
    VALUES($1,$2,'failed',statement_timestamp()) RETURNING id`,[f.member.id,inbox.email]);
  // A terminal row is deliberately absent from the upgrade backfill.
  assert.equal((await f.db.pool.query("SELECT 1 FROM mail_delivery_queue_heads WHERE queue_owner=$1",['user:'+f.member.id])).rowCount,0);
  assert.deepEqual(await response(await f.request(f.admin,'/admin/mail/queue/'+job!.id+'/retry','POST',{}),200),{retried:1});
  await eventually(async () => (await f.db.pool.query("SELECT 1 FROM mail_delivery WHERE id=$1 AND state='sent'",[job!.id])).rowCount===1 || undefined,
    'a pre-upgrade delivery was stranded on retry');
  assert.equal((await f.db.pool.query("SELECT 1 FROM mail_delivery_queue_heads WHERE queue_owner=$1",['user:'+f.member.id])).rowCount,1);
});

async function queueNotifications(f:Fixture,count:number) {
  for (let i=0;i<count;i++) await f.issue('Накладная смены '+i);
  await eventually(async () => {
    const {rows:[row]} = await f.db.pool.query<{total:number}>(`SELECT count(*)::int AS total FROM mail_delivery
      WHERE issue_id IS NOT NULL AND user_id=$1 AND state='queued'`,[f.member.id]);
    return row?.total===count || undefined;
  },'issue notification backlog did not queue');
}

async function deadReplica(f:Fixture) {
  const id = randomUUID();
  await f.db.pool.query("INSERT INTO mail_delivery_workers VALUES ($1,statement_timestamp()-interval '1 second')",[id]);
  return id;
}

test('a reset claimed by a dead replica reaches SMTP within five seconds; sending waits for its lease',async t => {
  const f = await mailFixture(t);
  const {email} = await verifiedPriorityRecipient(f);
  await f.configureSmtp();
  await holdSmtp(f);
  await queueNotifications(f,2);
  const reset = await queuedReset(f,email);
  const replica = await deadReplica(f);
  const {rows} = await f.db.pool.query<{id:string}>('SELECT id FROM mail_delivery WHERE issue_id IS NOT NULL AND user_id=$1',[f.member.id]);
  const [sending,preparing] = rows;
  assert.ok(sending && preparing);
  const liveReplica = randomUUID();
  await f.db.pool.query("INSERT INTO mail_delivery_workers VALUES ($1,statement_timestamp()+interval '1 hour')",[liveReplica]);
  await f.db.pool.query(`UPDATE mail_delivery SET state=CASE WHEN id=$2 THEN 'sending' ELSE 'preparing' END,
    attempts=1,lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '60 seconds',
    claim_worker_id=CASE WHEN id=$3 THEN $5::uuid ELSE $4::uuid END WHERE id IN ($1,$2,$3)`,
  [reset.id,sending.id,preparing.id,replica,liveReplica]);
  const resetDeadline = AbortSignal.timeout(5000);
  await releaseSmtp(f);
  await waitForReset(f,reset.id);
  assert.equal(resetDeadline.aborted,false);
  const states = async () => (await f.db.pool.query<{id:string;state:string;last_error:string|null}>(
    'SELECT id,state,last_error FROM mail_delivery WHERE id=ANY($1::uuid[])',[rows.map(row=>row.id)])).rows;
  assert.equal((await states()).find(row=>row.id===sending.id)?.state,'sending');
  assert.equal((await states()).find(row=>row.id===preparing.id)?.state,'preparing');
  await f.db.pool.query("UPDATE mail_delivery SET lease_until=now()-interval '1 second' WHERE id=$1",[sending.id]);
  await eventually(async () => {
    const row = (await states()).find(row=>row.id===sending.id);
    return row?.state==='uncertain' && row.last_error==='MAIL_ACK_UNKNOWN' || undefined;
  },'expired SMTP DATA lease did not become uncertain');
});

test('A: password reset receives the first SMTP claim ahead of 30 ready issue notifications for the same user',async t => {
  const f = await mailFixture(t);
  const {email} = await verifiedPriorityRecipient(f);
  await f.configureSmtp();
  await holdSmtp(f);
  await queueNotifications(f,30);
  const reset = await queuedReset(f,email);
  await f.db.pool.query(`
    CREATE TABLE mail_test_claims (sequence bigint GENERATED ALWAYS AS IDENTITY, delivery_id uuid);
    CREATE FUNCTION record_mail_test_claim() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO mail_test_claims(delivery_id) VALUES(NEW.id); RETURN NULL; END
    $$;
    CREATE TRIGGER record_mail_test_claim AFTER UPDATE OF attempts ON mail_delivery FOR EACH ROW
    WHEN (NEW.attempts>OLD.attempts) EXECUTE FUNCTION record_mail_test_claim();
  `);
  await releaseSmtp(f);
  await waitForReset(f,reset.id);
  const {rows:[first]} = await f.db.pool.query<{delivery_id:string}>(
    'SELECT delivery_id FROM mail_test_claims ORDER BY sequence LIMIT 1');
  assert.equal(first?.delivery_id,reset.id,'password reset was not the first SMTP claim');
  const {rowCount} = await f.db.pool.query(`SELECT FROM mail_delivery
    WHERE user_id=$1 AND issue_id IS NOT NULL AND state='sent'
      AND completed_at<(SELECT completed_at FROM mail_delivery WHERE id=$2)`,[f.member.id,reset.id]);
  assert.equal(rowCount,0,'an ordinary notification reached SMTP before the password reset');
});

test('B: password reset reaches SMTP within five seconds while two abandoned ordinary leases are still held',async t => {
  const f = await mailFixture(t);
  const {email} = await verifiedPriorityRecipient(f);
  await f.configureSmtp();
  await holdSmtp(f);
  await queueNotifications(f,2);
  await f.db.pool.query(`UPDATE mail_delivery SET state='preparing',attempts=1,lease_id=gen_random_uuid(),
    lease_until=clock_timestamp()+interval '60 seconds' WHERE issue_id IS NOT NULL AND user_id=$1`,[f.member.id]);
  const reset = await queuedReset(f,email);
  const started = performance.now();
  await releaseSmtp(f);
  await waitForReset(f,reset.id);
  t.diagnostic('password reset reached SMTP in '+(performance.now()-started).toFixed(1)+' ms');
  assert.ok(performance.now()-started<=5000);
  assert.equal((await f.db.pool.query("SELECT FROM mail_delivery WHERE user_id=$1 AND state='preparing'",[f.member.id])).rowCount,2);
});

test('ordinary mail applies owner quota during competition and ignores abandoned leases',async t => {
  const f = await mailFixture(t);
  const replica = randomUUID();
  const {pool} = f.db;
  await pool.query("INSERT INTO mail_delivery_workers VALUES ($1,statement_timestamp()+interval '1 hour')",[replica]);
  await pool.query(`INSERT INTO mail_delivery(user_id,state,lease_id,lease_until,claim_worker_id)
    SELECT $1,'preparing',gen_random_uuid(),statement_timestamp()+interval '1 hour',$2 FROM generate_series(1,2)`,
  [f.member.id,replica]);
  await pool.query('INSERT INTO mail_delivery(user_id) VALUES ($1),($1),($2)',[f.member.id,f.viewer.id]);
  const prioritizeMember = () => pool.query(`UPDATE mail_delivery_queue_heads SET due_since=
    CASE WHEN queue_owner=$1 THEN now()-interval '2 seconds' ELSE now()-interval '1 second' END
    WHERE lane='transactional' AND due`,['user:'+f.member.id]);
  const claimOwner = async () => (await f.db.transaction(({client}) =>
    claimMailDelivery<{user_id:string}>(client,2,replica)))?.user_id;
  await prioritizeMember();
  assert.equal(await claimOwner(),f.viewer.id,'an owner below quota must go first');
  assert.equal(await claimOwner(),f.member.id,'the only ready owner can borrow an idle slot');
  await pool.query('INSERT INTO mail_delivery(user_id) VALUES ($1)',[f.viewer.id]);
  await pool.query('UPDATE mail_delivery_workers SET alive_until=statement_timestamp() WHERE id=$1',[replica]);
  await prioritizeMember();
  assert.equal(await claimOwner(),f.member.id,'active leases from a dead replica no longer count against quota');
});

async function bulkRecipients(f:Fixture) {
  const people = [f.member.id];
  for (const name of ['Диспетчер склада','Менеджер приёмки','Контролёр смены','Координатор отгрузки','Начальник участка']) {
    const user = await f.user(name);
    await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')",[f.main.id,user.id]);
    await f.recipient(user,{...defaultMailPreferences,timing:'immediate'});
    people.push(user.id);
  }
  const path = '/projects/'+f.main.id+'/notification-scheme';
  const {scheme,projectVersion} = await response<ProjectNotificationScheme>(await f.request(f.admin,path),200);
  await response(await f.request(f.admin,path,'PATCH',{
    schemeId:scheme.id,version:scheme.version,projectVersion,rules:{updated:people.map(id=>'user:'+id)},
  }),200);
  return people;
}

test('a notifying 1,000-issue bulk edit and dead leases leave reset and new notifications under five seconds',async t => {
  const f = await mailFixture(t);
  const {email} = await verifiedPriorityRecipient(f);
  const recipients = await bulkRecipients(f);
  await f.configureSmtp();
  await holdSmtp(f);
  await queueNotifications(f,2);
  await seedBulkIssues(f,998);
  await editBulk(f,1000);
  await waitForBulkMail(f,1000);
  const replica = await deadReplica(f);
  const bulkIds = await f.db.transaction(async ({client}) => {
    const {rows} = await client.query<{id:string;user_id:string;bulk_project_id:string|null}>(`
      UPDATE mail_delivery SET state='preparing',attempts=1,lease_id=gen_random_uuid(),
        lease_until=clock_timestamp()+interval '60 seconds',claim_worker_id=$2
      WHERE state='queued' AND (
        (bulk_project_id=$3 AND user_id=ANY($4::uuid[]))
        OR id IN (
          SELECT id FROM mail_delivery WHERE user_id=$1 AND state='queued' AND bulk_project_id IS NULL
            AND issue_id IS NOT NULL ORDER BY available_at,id LIMIT 2
        )
      )
      RETURNING id,user_id,bulk_project_id`,[f.member.id,replica,f.main.id,recipients]);
    const bulk = rows.filter(row=>row.bulk_project_id===f.main.id);
    assert.deepEqual(bulk.map(row=>row.user_id).sort(),recipients.sort(),
      'six real bulk notifications must have unexpired leases held by the dead replica');
    assert.equal(rows.length-bulk.length,2);
    return bulk.map(row=>row.id);
  });
  t.diagnostic('leased six real bulk summaries and two ordinary notifications on the dead replica');
  const resetDeadline = AbortSignal.timeout(5000);
  await releaseSmtp(f);
  const reset = await queuedReset(f,email);
  await waitForReset(f,reset.id);
  assert.equal(resetDeadline.aborted,false);
  const notificationDeadline = AbortSignal.timeout(5000);
  const fresh = await f.issue('Срочная отгрузка после сбоя');
  await eventually(async () => (await f.db.pool.query(
    "SELECT FROM mail_delivery WHERE user_id=$1 AND issue_id=$2 AND state='sent'",[f.member.id,fresh.id])).rowCount===1 || undefined,
  'fresh notification did not reach SMTP within five seconds',5000);
  assert.equal(notificationDeadline.aborted,false);
  await waitForBulkMail(f,1000);
  await eventually(async () => (await f.db.pool.query(
    "SELECT FROM mail_delivery WHERE id=ANY($1::uuid[]) AND state='sent'",[bulkIds])).rowCount===6 || undefined,
  'the six abandoned bulk summaries did not reach SMTP');
  const {rows:[turn]} = await f.db.pool.query<{lane:string}>(
    "SELECT lane FROM mail_delivery_queue_heads WHERE queue_owner=$1 AND lane='bulk'",['project:'+f.main.id]);
  assert.equal(turn?.lane,'bulk','bulk mail must be queued by source project');
});
