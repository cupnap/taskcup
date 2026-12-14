import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {defaultMailPreferences,type BulkTask,type DeliveredEvent} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {DiagnosticTelemetry} from '../src/core/diagnostics/telemetry';
import {MailEnqueue} from '../src/modules/mail/enqueue';
import {MasterBulkMailEnqueue} from './fixtures/mail-bulk-master';
import {bulkNotificationDeliveries} from '../src/modules/notifications';
import {editBulk,holdSmtp,seedBulkIssues,waitForBulkMail} from './fixtures/mail-bulk';
import {eventually,mailFixture} from './fixtures/mail-test';
import {messageId} from '../src/modules/mail/tokens';
import {readMailbox} from './fixtures/greenmail';
import {response} from './issues-fixture';
import {createTestServer} from './harness';

type F = Awaited<ReturnType<typeof mailFixture>>;
type Event = Extract<DeliveredEvent,{type:'bulk.completed'}>;
type Inbox = Awaited<ReturnType<F['recipient']>>;
async function taskEvent(f:F,id:string) {
  return eventually(async () => (await f.db.pool.query<Event>(`
    SELECT id,type,payload FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1`,[id])).rows[0],
  'bulk task has no completion event',60_000);
}

async function cursorPassed(f:F,event:Event) {
  return eventually(async () => (await f.db.pool.query(`
    SELECT 1 FROM outbox_consumers c JOIN outbox_events e ON e.id=$1
    WHERE c.consumer='mail.enqueue.bulk' AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`,[event.id])).rowCount===1 || undefined,
  'mail.enqueue.bulk did not finish',60_000);
}

async function pauseFirstPublication(f:F) {
  await f.db.pool.query(`
    CREATE SEQUENCE review_first_publication;
    CREATE FUNCTION review_wait_first() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('review_first_publication')=1 THEN
        PERFORM set_config('lock_timeout','0',true);
        PERFORM pg_advisory_xact_lock(23351);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER review_wait_first BEFORE INSERT ON mail_delivery FOR EACH ROW
      WHEN (NEW.bulk_project_id IS NOT NULL AND NEW.notification_batch_id IS NOT NULL) EXECUTE FUNCTION review_wait_first();
  `);
}

async function publicationPid(f:F) {
  return eventually(async () => (await f.db.pool.query<{pid:number}>(`
    SELECT pid FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
      AND locktype='advisory' AND classid=0 AND objid=23351 AND NOT granted`)).rows[0]?.pid,
  'first publisher failed to reach the final insert');
}

const records = async (f:F,event:Event) => (await f.db.pool.query<{
  id:string; user_id:string; notification_batch_id:string|null; state:string; items:{issueId:string}[];
}>(`SELECT id,user_id,notification_batch_id,state,items FROM mail_delivery
  WHERE bulk_project_id=$1 AND items @> '[{"kind":"updated"}]' AND items->0->>'actorId'=$2
  ORDER BY id`,[f.main.id,event.payload.actorId])).rows;

for (const competitor of ['latest','master'] as const) {
  test('publication overlaps a '+competitor+' handler for the same event',async t => {
    const f = await mailFixture(t);
    await f.recipient(f.member);
    await seedBulkIssues(f,125);
    await f.configureSmtp();
    await holdSmtp(f);
    const event = await taskEvent(f,await editBulk(f,125));
    await waitForBulkMail(f,125);
    await cursorPassed(f,event);
    const expected = (await records(f,event)).flatMap(row=>row.items.map(item=>item.issueId)).sort();
    assert.equal(new Set(expected).size,125);
    const ids = (await bulkNotificationDeliveries(f.db.pool,event)).map(row=>row.event.id);
    await f.db.pool.query('DELETE FROM mail_delivery WHERE notification_batch_id=$1',[event.id]);
    await f.db.pool.query('DELETE FROM mail_source_events WHERE event_id=ANY($1::uuid[])',[ids]);
    await pauseFirstPublication(f);
    const latest = f.app.get(MailEnqueue);
    const master = new MasterBulkMailEnqueue(f.db,f.app.get(AccessService));
    const signal = new AbortController().signal;
    const blocker = await f.db.pool.connect();
    let first:Promise<unknown>|undefined;
    let second:Promise<unknown>|undefined;
    try {
      await blocker.query('SELECT pg_advisory_lock(23351)');
      first = latest['enqueueBulk'](event,signal);
      void first.catch(()=>undefined);
      const pid = await publicationPid(f);
      assert.equal((await records(f,event)).length,0);
      assert.equal((await f.db.pool.query('SELECT FROM mail_bulk_projections WHERE source_id=$1',[event.id])).rowCount,125);
      assert.equal((await f.db.pool.query('SELECT FROM mail_source_events WHERE event_id=ANY($1::uuid[])',[ids])).rowCount,0);
      second = competitor==='latest' ? latest['enqueueBulk'](event,signal) : master.enqueueBulk(event,signal);
      void second.catch(()=>undefined);
      const waiting = await eventually(async() => (await f.db.pool.query<{query:string}>(`
        SELECT query FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`,[pid])).rows[0],
      'the second processor never competed for publication or receipts');
      assert.match(waiting.query,competitor==='latest' ? /DELETE FROM mail_bulk_projections/ : /INSERT INTO mail_source_events/);
    } finally {
      await blocker.query('SELECT pg_advisory_unlock(23351)');
      blocker.release();
      const completed = await Promise.allSettled([first,second]);
      assert.ok(completed.every(p=>p.status==='fulfilled'),JSON.stringify(completed));
    }
    const rows = await records(f,event);
    t.diagnostic(JSON.stringify({competitor,letters:rows.map(row=>({batch:!!row.notification_batch_id,items:row.items.length}))}));
    assert.deepEqual(rows.map(row=>row.notification_batch_id),[event.id]);
    assert.deepEqual(rows[0]?.items.map(item=>item.issueId).sort(),expected);
    assert.equal((await f.db.pool.query('SELECT FROM mail_bulk_projections WHERE source_id=$1',[event.id])).rowCount,0);
    assert.equal((await f.db.pool.query('SELECT FROM mail_source_events WHERE event_id=ANY($1::uuid[])',[ids])).rowCount,125);
  });
}

async function updateTitle(f:F,ids:string[],title:string) {
  return response<BulkTask>(await f.request(f.admin,'/bulk/tasks','POST',{
    selection:{issues:ids},operation:{kind:'edit',fields:{title}},notify:true,
  }),202);
}

async function deliveryMessages(inbox:Inbox,ids:string[]) {
  const keys = new Set(ids.map(messageId));
  return eventually(async () => {
    const messages = (await readMailbox(inbox)).filter(mail=>mail.messageId && keys.has(mail.messageId));
    return messages.length>=ids.length ? messages : undefined;
  },'SMTP did not accept the expected messages',40_000);
}

test('overlapping operations by one author reach immediate, grouped and daily inboxes',async t => {
  const f = await mailFixture(t);
  const grouped = await f.recipient(f.member);
  const immediate = await f.recipient(f.viewer,{...defaultMailPreferences,timing:'immediate'});
  const daily = await f.recipient(f.outsider,{...defaultMailPreferences,digest:'daily'});
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[f.main.id,f.outsider.id]);
  await seedBulkIssues(f,90);
  const ids = (await f.db.pool.query<{id:string}>('SELECT id FROM issues WHERE project_id=$1 ORDER BY number',[f.main.id])).rows.map(row=>row.id);
  await f.db.pool.query(`INSERT INTO issue_watchers(issue_id,user_id)
    SELECT i,u FROM unnest($1::uuid[]) i CROSS JOIN unnest($2::uuid[]) u`,[ids,[f.viewer.id,f.outsider.id]]);
  await f.configureSmtp();
  await pauseFirstPublication(f);
  const blocker = await f.db.pool.connect();
  let first:Event;
  let second:Event;
  const firstIds = ids.slice(0,70);
  const secondIds = ids.slice(20);
  try {
    await blocker.query('SELECT pg_advisory_lock(23351)');
    first = await taskEvent(f,(await updateTitle(f,firstIds,'Сверить накладные первой смены')).id);
    const publisher = await publicationPid(f);
    second = await taskEvent(f,(await updateTitle(f,secondIds,'Подтвердить вес второй смены')).id);
    assert.equal(await publicationPid(f),publisher);
    assert.equal(first.payload.actorId,second.payload.actorId);
    assert.equal((await records(f,first)).length,0);
  } finally {
    await blocker.query('SELECT pg_advisory_unlock(23351)');
    blocker.release();
  }
  await cursorPassed(f,second!);
  const letters = await eventually(async() => {
    const found = await records(f,first!);
    return found.length && found.every(row=>row.state==='sent') ? found : undefined;
  },'instant deliveries did not finish',60_000);
  assert.equal(letters.length,4);
  for (const [reader,inbox] of [[f.member,grouped],[f.viewer,immediate]] as const) {
    const received = letters.filter(row=>row.user_id===reader.id);
    assert.equal((await deliveryMessages(inbox,received.map(row=>row.id))).length,2);
    for (const [event,expected] of [[first!,firstIds],[second!,secondIds]] as const) {
      const byOperation = received.filter(row=>row.notification_batch_id===event.id);
      assert.equal(byOperation.length,1);
      assert.deepEqual(byOperation[0]?.items.map(item=>item.issueId).sort(),[...expected].sort());
    }
  }
  const {rows:[digest]} = await f.db.pool.query<{id:string;state:string;linked:number;ids:string[]}>(`
    SELECT d.id,d.state,count(*)::int AS linked,array_agg(item->>'issueId' ORDER BY item->>'issueId') AS ids
    FROM mail_delivery d JOIN mail_digest_items m ON m.delivery_id=d.id
    JOIN mail_source_events s ON m.source_id=s.digest_id
    CROSS JOIN LATERAL jsonb_array_elements(s.digest_items) item
    WHERE d.user_id=$1 AND d.digest AND item->>'kind'='updated'
    GROUP BY d.id`,[f.outsider.id]);
  assert.ok(digest);
  assert.equal(digest.state,'queued');
  assert.equal(digest.linked,140);
  assert.deepEqual(digest.ids,[...firstIds,...secondIds].sort());
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE id=$1',[digest.id]);
  const dailyMail = await deliveryMessages(daily,[digest.id]);
  assert.equal(dailyMail.length,1);
  assert.equal(new Set(dailyMail[0]?.text?.match(/\bSHIP-\d+\b/g) ?? []).size,90);
  assert.equal((await f.db.pool.query('SELECT FROM mail_bulk_projections WHERE source_id IN ($1,$2)',[first!.id,second!.id])).rowCount,0);
  t.diagnostic(JSON.stringify({instantByTiming:{immediate:2,grouped:2},dailyMessages:dailyMail.length,dailyItems:digest.linked,sharedIssues:50}));
});

test('3454 applies with all existing mail-protocol tables locked by another session',async t => {
  const name = '3454_mail_bulk_projections.sql';
  const ddl = await readFile(join(__dirname,'../migrations/mail',name),'utf8');
  const server = await createTestServer(undefined,undefined,'3454',async pool => {
    assert.equal((await pool.query("SELECT to_regclass('mail_bulk_projections') AS relation")).rows[0].relation,null);
    const legacy = await pool.connect();
    const upgrade = await pool.connect();
    try {
      await legacy.query('BEGIN');
      await legacy.query('LOCK TABLE mail_delivery,mail_source_events,outbox_events IN ACCESS EXCLUSIVE MODE');
      await upgrade.query('BEGIN');
      await upgrade.query("SET LOCAL lock_timeout='100ms'");
      await upgrade.query(ddl);
      const {rows} = await upgrade.query<{indexname:string}>(`
        SELECT indexname FROM pg_indexes WHERE schemaname=current_schema() AND tablename='mail_bulk_projections' ORDER BY indexname`);
      assert.deepEqual(rows.map(row=>row.indexname),['mail_bulk_projections_age','mail_bulk_projections_pkey']);
    } finally {
      await upgrade.query('ROLLBACK');
      await legacy.query('ROLLBACK');
      upgrade.release();
      legacy.release();
    }
  });
  t.after(()=>server.close());
  assert.equal((await server.db.pool.query('SELECT FROM taskcup_migrations WHERE name=$1',[name])).rowCount,1);
  t.diagnostic('DDL completed with the three existing protocol tables locked; regular migrator registered 3454');
});

test('SMTP continues individual letters after partial master publication',async t => {
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member,{...defaultMailPreferences,timing:'immediate'});
  const count = 75;
  await seedBulkIssues(f,count);
  await f.configureSmtp();
  await holdSmtp(f);
  const event = await taskEvent(f,await editBulk(f,count));
  await waitForBulkMail(f,count);
  await cursorPassed(f,event);
  const expected = (await records(f,event)).flatMap(row=>row.items.map(item=>item.issueId)).sort();
  const ids = (await bulkNotificationDeliveries(f.db.pool,event)).map(row=>row.event.id);
  await f.db.pool.query('DELETE FROM mail_delivery WHERE notification_batch_id=$1',[event.id]);
  await f.db.pool.query('DELETE FROM mail_source_events WHERE event_id=ANY($1::uuid[])',[ids]);
  await f.db.pool.query(`
    CREATE SEQUENCE review_master_publication;
    CREATE FUNCTION review_wait_master() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('review_master_publication')=51 THEN PERFORM pg_advisory_xact_lock(23351); END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER review_wait_master BEFORE INSERT ON mail_delivery FOR EACH ROW
      WHEN (NEW.bulk_project_id IS NOT NULL AND NEW.notification_batch_id IS NULL) EXECUTE FUNCTION review_wait_master();
  `);
  const master = new MasterBulkMailEnqueue(f.db,f.app.get(AccessService));
  const signal = new AbortController().signal;
  const blocker = await f.db.pool.connect();
  let stopped:Promise<unknown>|undefined;
  try {
    await blocker.query('SELECT pg_advisory_lock(23351)');
    stopped = assert.rejects(master.enqueueBulk(event,signal),{code:'57P01'});
    void stopped.catch(()=>undefined);
    const pid = await publicationPid(f);
    const legacy = await records(f,event);
    assert.equal(legacy.length,50);
    assert.ok(legacy.every(row=>row.notification_batch_id===null && row.items.length===1));
    assert.equal((await blocker.query('SELECT pg_terminate_backend($1) AS stopped',[pid])).rows[0].stopped,true);
  } finally {
    await blocker.query('SELECT pg_advisory_unlock(23351)');
    blocker.release();
    await stopped;
  }
  await f.app.get(MailEnqueue)['enqueueBulk'](event,signal);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  const ready = await eventually(async() => {
    const found = await records(f,event);
    return found.length && found.every(row=>row.state==='sent') ? found : undefined;
  },'SMTP did not finish all replay deliveries',90_000);
  assert.deepEqual(ready.flatMap(row=>row.items.map(item=>item.issueId)).sort(),expected);
  const delivered = await deliveryMessages(inbox,ready.map(row=>row.id));
  const summaries = ready.filter(row=>row.notification_batch_id===event.id);
  const legacyLetters = ready.filter(row=>row.notification_batch_id===null);
  const distinct = new Set(delivered.flatMap(mail=>mail.text?.match(/\bSHIP-\d+\b/g) ?? [])).size;
  assert.equal(distinct,count);
  t.diagnostic(JSON.stringify({smtp:delivered.length,distinct,legacy:legacyLetters.length,
    summaries:summaries.map(row=>row.items.length)}));
  assert.equal(legacyLetters.length,count);
  assert.deepEqual(summaries,[]);
  assert.equal(delivered.length,count);
});

test('a late dead-letter retry cannot send only the already staged portion of an expired operation',async t => {
  const f = await mailFixture(t);
  await f.recipient(f.member);
  await seedBulkIssues(f,120);
  await f.configureSmtp();
  await holdSmtp(f);
  const event = await taskEvent(f,await editBulk(f,120));
  await waitForBulkMail(f,120);
  await cursorPassed(f,event);
  const ids = (await bulkNotificationDeliveries(f.db.pool,event)).map(row=>row.event.id);
  await f.db.pool.query('DELETE FROM mail_delivery WHERE notification_batch_id=$1',[event.id]);
  await f.db.pool.query('DELETE FROM mail_source_events WHERE event_id=ANY($1::uuid[])',[ids]);
  await f.db.pool.query(`
    CREATE SEQUENCE review_expiry_stage;
    CREATE FUNCTION review_pause_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('review_expiry_stage')=51 THEN PERFORM pg_advisory_xact_lock(23351); END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER review_pause_expiry BEFORE INSERT ON mail_bulk_projections FOR EACH ROW EXECUTE FUNCTION review_pause_expiry();
  `);
  await f.db.pool.query("UPDATE outbox_events SET created_at=now()-interval '6 days 23 hours' WHERE id=$1",[event.id]);
  const crash = new AbortController();
  const blocker = await f.db.pool.connect();
  let stopped:Promise<unknown>|undefined;
  try {
    await blocker.query('SELECT pg_advisory_lock(23351)');
    stopped = assert.rejects(f.app.get(MailEnqueue)['enqueueBulk'](event,crash.signal),{message:'publication interrupted'});
    void stopped.catch(()=>undefined);
    await publicationPid(f);
    crash.abort(new Error('publication interrupted'));
  } finally {
    await blocker.query('SELECT pg_advisory_unlock(23351)');
    blocker.release();
    await stopped;
  }
  assert.equal((await records(f,event)).length,0);
  assert.equal((await f.db.pool.query('SELECT FROM mail_bulk_projections WHERE source_id=$1',[event.id])).rowCount,50);
  await f.db.pool.query("UPDATE outbox_events SET created_at=now()-interval '7 days 1 second' WHERE id=$1",[event.id]);
  const {rows:[letter]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO outbox_dead_letters(consumer,event_id,type,payload,attempts,error,retry_at)
    VALUES ('mail.enqueue.bulk',$1,$2,$3,5,'review interruption',now()) RETURNING id`,[event.id,event.type,event.payload]);
  assert.ok(letter);
  await eventually(async() => !(await f.db.pool.query('SELECT 1 FROM outbox_dead_letters WHERE id=$1',[letter.id])).rowCount || undefined,
    'the durable replay did not finish');
  const current = await records(f,event);
  const stagedAfterReplay = (await f.db.pool.query('SELECT FROM mail_bulk_projections WHERE source_id=$1',[event.id])).rowCount;
  const receiptsAfterReplay = (await f.db.pool.query('SELECT FROM mail_source_events WHERE event_id=ANY($1::uuid[])',[ids])).rowCount;
  await f.db.pool.query('DELETE FROM mail_delivery WHERE notification_batch_id=$1',[event.id]);
  await f.db.pool.query('DELETE FROM mail_source_events WHERE event_id=ANY($1::uuid[])',[ids]);
  await new MasterBulkMailEnqueue(f.db,f.app.get(AccessService)).enqueueBulk(event,new AbortController().signal);
  const previous = await records(f,event);
  t.diagnostic(JSON.stringify({total:120,stagedBeforeExpiry:50,stagedAfterReplay,
    latest:current.map(row=>row.items.length),master:previous.map(row=>row.items.length)}));
  assert.equal(previous.length,0);
  assert.equal(stagedAfterReplay,0);
  assert.equal(current.length,0,'the seven-day source deadline must also apply to staged data at publication');
  assert.equal(receiptsAfterReplay,0);
  const logged = f.app.get(DiagnosticTelemetry).recentLogs().filter(log => log.event==='mail_bulk_projections_expired');
  assert.deepEqual(logged.map(({component,discarded}) => ({component,discarded})),[{component:'deliveries',discarded:50}]);
});
