import assert from 'node:assert/strict';
import test from 'node:test';
import type {DeliveredEvent} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {claimMailDelivery} from '../src/modules/mail/delivery-claims';
import {MailEnqueue} from '../src/modules/mail/enqueue';
import {bulkNotificationDeliveries} from '../src/modules/notifications';
import {editBulk,holdSmtp,seedBulkIssues,waitForBulkMail} from './fixtures/mail-bulk';
import {claimMailDelivery as claimMaster} from './fixtures/mail-delivery-claims-master';
import {MasterBulkMailEnqueue} from './fixtures/mail-bulk-master';
import {verifiedPriorityRecipient} from './fixtures/mail-priority';
import {eventually,mailFixture} from './fixtures/mail-test';

test('S3: replay after a partial bulk outbox delivery queues each recipient-issue pair once',async t => {
  const f = await mailFixture(t);
  const count = 300;
  await verifiedPriorityRecipient(f);
  await seedBulkIssues(f,count);
  await f.configureSmtp();
  await holdSmtp(f);
  const taskId = await editBulk(f,count);
  await waitForBulkMail(f,count);
  const event = await completedBulkEvent(f,taskId);
  const eventIds = await projectionIds(f,event);
  const queued = async () => (await f.db.pool.query<{user_id:string;issue_id:string}>(
    "SELECT user_id,item->>'issueId' AS issue_id FROM mail_delivery, LATERAL jsonb_array_elements(items) item WHERE bulk_project_id=$1 ORDER BY user_id,issue_id",[f.main.id])).rows;
  const expected = await queued();
  assert.equal(expected.length,count);
  assert.equal(new Set(expected.map(row=>row.user_id+':'+row.issue_id)).size,count);
  await f.db.pool.query('DELETE FROM mail_delivery WHERE bulk_project_id=$1',[f.main.id]);
  await f.db.pool.query('DELETE FROM mail_source_events WHERE event_id=ANY($1::uuid[])',[eventIds]);
  await pauseBulkInsert(f,'stage',51);
  const enqueue = f.app.get(MailEnqueue);
  const crash = new AbortController();
  const connection = await f.db.pool.connect();
  try {
    await connection.query('SELECT pg_advisory_lock(23351)');
    const interrupted = assert.rejects(enqueue['enqueueBulk'](event,crash.signal),{message:'replica restart'});
    try {
      await eventually(async () => await stagedCount(f,event.id)===50 || undefined,
        'bulk handler did not commit its first 50 projections');
      assert.deepEqual(await queued(),[]);
      assert.equal(await receiptCount(f,eventIds),0);
    } finally {
      crash.abort(new Error('replica restart'));
      await connection.query('SELECT pg_advisory_unlock(23351)');
      await interrupted;
    }
  } finally {
    connection.release();
  }
  assert.equal(await stagedCount(f,event.id),50);
  assert.deepEqual(await queued(),[]);
  assert.equal(await receiptCount(f,eventIds),0);
  await enqueue['enqueueBulk'](event,new AbortController().signal);
  await enqueue['enqueueBulk'](event,new AbortController().signal);
  await enqueue.enqueue(event);
  assert.deepEqual(await queued(),expected);
  assert.equal(await stagedCount(f,event.id),0);
  assert.equal(await receiptCount(f,eventIds),count);
});

const versions = [
  ['latest','latest'],['master','master'],['latest','master'],['master','latest'],
  ['latest','latest','publication'],['latest','master','publication'],
] as const;

for (const [first,second,crashAt] of versions) {
  const phase = crashAt === 'publication' ? 'final publication' : 'mid-portion';
  const dispatcher = crashAt === 'publication' ? 'master' : second;
  test(phase+' PostgreSQL disconnect then resume: '+first+' → '+second,async t => {
    const f = await mailFixture(t);
    const count = 150;
    await verifiedPriorityRecipient(f);
    await seedBulkIssues(f,count);
    await f.configureSmtp();
    await holdSmtp(f);
    const taskId = await editBulk(f,count);
    await waitForBulkMail(f,count);
    const event = await completedBulkEvent(f,taskId);
    const eventIds = await projectionIds(f,event);

    const snapshot = async () => (await f.db.pool.query<{issue_id:string;ready:boolean;summary:boolean}>(`
      SELECT item->>'issueId' AS issue_id,d.available_at<=statement_timestamp() AS ready,
        d.notification_batch_id IS NOT NULL AS summary
      FROM mail_delivery d CROSS JOIN LATERAL jsonb_array_elements(d.items) item
      WHERE d.bulk_project_id=$1 AND d.user_id=$2 ORDER BY issue_id`,[f.main.id,f.member.id])).rows;
    const expected = (await snapshot()).map(row=>row.issue_id);
    assert.equal(new Set(expected).size,count);
    await f.db.pool.query('DELETE FROM mail_delivery WHERE bulk_project_id=$1',[f.main.id]);
    await f.db.pool.query('DELETE FROM mail_source_events WHERE event_id=ANY($1::uuid[])',[eventIds]);
    const stagedPortion = first==='latest' && crashAt!=='publication';
    await pauseBulkInsert(f,stagedPortion ? 'stage' : 'delivery',crashAt==='publication' ? 1 : 75);
    const committed = first==='latest'
      ? {staged:crashAt==='publication' ? count : 50,receipts:0,queued:0}
      : {staged:0,receipts:50,queued:50};

    const latest = f.app.get(MailEnqueue);
    const master = new MasterBulkMailEnqueue(f.db,f.app.get(AccessService));
    const signal = new AbortController().signal;
    const invoke = (version:typeof first) => version==='latest' ? latest['enqueueBulk'](event,signal) : master.enqueueBulk(event,signal);
    const blocker = await f.db.pool.connect();
    try {
      await blocker.query('SELECT pg_advisory_lock(23351)');
      const interrupted = assert.rejects(invoke(first),{code:'57P01'});
      try {
        const victim = await eventually(async()=> (await f.db.pool.query<{pid:number}>(`
          SELECT pid FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND locktype='advisory' AND classid=0 AND objid=23351 AND NOT granted`)).rows[0],
        'insert did not block during '+phase);
        assert.deepEqual({staged:await stagedCount(f,event.id),receipts:await receiptCount(f,eventIds),queued:(await snapshot()).length},committed);
        assert.equal((await blocker.query('SELECT pg_terminate_backend($1) AS stopped',[victim.pid])).rows[0].stopped,true);
      } finally {
        await blocker.query('SELECT pg_advisory_unlock(23351)');
        await interrupted;
      }
    } finally { blocker.release(); }

    const staged = await stagedCount(f,event.id);
    const receipts = await receiptCount(f,eventIds);
    assert.deepEqual({staged,receipts,queued:(await snapshot()).length},committed,
      'disconnect must roll back the entire interrupted transaction');
    await invoke(second);
    await invoke(second);
    const observed = await snapshot();
    const ready = observed.filter(row=>row.ready).length;
    t.diagnostic(JSON.stringify({expected:count,stagedBeforeResume:staged,receiptsBeforeResume:receipts,resumed:observed.length,
      unique:new Set(observed.map(row=>row.issue_id)).size,dispatchable:ready}));
    assert.deepEqual(observed.map(row=>row.issue_id),expected);
    assert.equal(ready,count,'all committed notifications must be dispatchable after recovery');
    assert.equal(await receiptCount(f,eventIds),count);
    // Both versions must treat this completed handoff as a replay, even after the dispatcher claims the rows.
    const claimed: string[] = [];
    let letters = 0;
    type Job = {bulk_project_id:string|null;user_id:string;items:{issueId:string}[]};
    for (let attempt=0; attempt<=count+1; attempt++) {
      const job = await f.db.transaction(async ({client}) => dispatcher==='master'
        ? (await claimMaster<Job>(client,2,true))?.job : claimMailDelivery<Job>(client));
      if (!job) break;
      if (job.bulk_project_id===f.main.id && job.user_id===f.member.id) {
        letters++;
        claimed.push(...job.items.map(item=>item.issueId));
      }
    }
    assert.deepEqual(claimed.sort(),expected,'the dispatcher must be able to claim every committed notification');
    const summary = first==='latest' && second==='latest';
    const format = [...new Set(observed.map(row=>row.summary ? 'summary' : 'individual'))];
    t.diagnostic(JSON.stringify({first,second,crashAt,dispatcher,letters,format}));
    await invoke('master');
    await invoke('latest');
    assert.deepEqual((await snapshot()).map(row=>row.issue_id),expected);
    assert.equal(await stagedCount(f,event.id),0);
    assert.deepEqual(format,summary ? ['summary'] : ['individual'],'the whole operation must use the first published format');
    assert.equal(letters,summary ? 1 : count);
  });
}

type Fixture = Awaited<ReturnType<typeof mailFixture>>;

async function completedBulkEvent(f:Fixture,taskId:string) {
  const {rows:[event]} = await f.db.pool.query<Extract<DeliveredEvent,{type:'bulk.completed'}>>(
    "SELECT id,type,payload FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1",[taskId]);
  assert.ok(event);
  await eventually(async () => (await f.db.pool.query(`SELECT FROM outbox_consumers c JOIN outbox_events e ON e.id=$1
    WHERE c.consumer='mail.enqueue.bulk' AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`,[event.id])).rowCount===1 || undefined,
  'initial test delivery did not finish');
  return event;
}

async function stagedCount(f:Fixture,sourceId:string) {
  return (await f.db.pool.query<{count:number}>(
    'SELECT count(*)::int FROM mail_bulk_projections WHERE source_id=$1',[sourceId])).rows[0]!.count;
}

async function projectionIds(f:Fixture,event:Extract<DeliveredEvent,{type:'bulk.completed'}>) {
  return (await bulkNotificationDeliveries(f.db.pool,event)).map(({event}) => event.id);
}

async function receiptCount(f:Fixture,eventIds:string[]) {
  return (await f.db.pool.query<{count:number}>(
    'SELECT count(*)::int FROM mail_source_events WHERE event_id=ANY($1::uuid[])',[eventIds])).rows[0]!.count;
}

async function pauseBulkInsert(f:Fixture,phase:'stage'|'delivery',at:number) {
  const target = phase==='stage' ? 'mail_bulk_projections FOR EACH ROW' :
    'mail_delivery FOR EACH ROW WHEN (NEW.bulk_project_id IS NOT NULL)';
  await f.db.pool.query(`
    CREATE SEQUENCE mail_test_bulk_count;
    CREATE FUNCTION pause_mail_test_bulk() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('mail_test_bulk_count')=${at} THEN PERFORM pg_advisory_xact_lock(23351); END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER pause_mail_test_bulk BEFORE INSERT ON ${target} EXECUTE FUNCTION pause_mail_test_bulk();
  `);
}
