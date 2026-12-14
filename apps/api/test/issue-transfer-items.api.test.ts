import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {IssueItemTransferQueue} from '../src/core/issue-transfer-items';
import {attemptIssueTransfer} from '../src/core/issue-transfer';
import {createTestServer} from './harness';

test('item transfer rotates owners, discards a failed item’s effects and continues beyond retry exhaustion', async t => {
  const {db,close} = await createTestServer();
  t.after(close);
  await db.pool.query(`
    CREATE SEQUENCE item_transfer_test_turn;
    CREATE TABLE item_transfer_test_owners (actor_id uuid PRIMARY KEY,last_dispatch bigint NOT NULL DEFAULT 0);
    CREATE TABLE item_transfer_test_jobs (
      id uuid PRIMARY KEY,actor_id uuid NOT NULL,attempts int NOT NULL DEFAULT 0,
      state text NOT NULL DEFAULT 'queued',processed int NOT NULL DEFAULT 0,total int NOT NULL,
      ready_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL
    );
    CREATE TABLE item_transfer_test_effects (id int PRIMARY KEY,label text);
    INSERT INTO item_transfer_test_effects VALUES(1,'первая'),(2,'заблокирована'),(3,'третья');
  `);
  type Job = {id:string;actor_id:string;attempts:number;processed:number;total:number};
  const queue = new IssueItemTransferQueue(db,{
    table:'item_transfer_test_jobs',owners:'item_transfer_test_owners',dispatchSequence:'item_transfer_test_turn',
    lock:'transfer.test',quota:3,quotaCode:'BULK_TASK_LIMIT',
  });
  const first = randomUUID();
  const second = randomUUID();
  const main = randomUUID();
  const another = randomUUID();
  const independent = randomUUID();
  await db.transaction(async tx => {
    for (const actor of [first,second]) await queue.admit(tx,actor);
    // Owners on the same turn are served in owner order, so give each a distinct turn: the first owner
    // has waited longer, and its next dispatch (2) comes after the second owner's turn (1).
    await tx.client.query('UPDATE item_transfer_test_owners SET last_dispatch=1 WHERE actor_id=$1',[second]);
    await tx.client.query("SELECT setval('item_transfer_test_turn',1)");
    await tx.client.query(`INSERT INTO item_transfer_test_jobs(id,actor_id,total,updated_at)
      VALUES($1,$2,3,now()-interval '3 second'),($3,$2,1,now()-interval '2 second'),($4,$5,1,now()-interval '1 second')`,
    [main,first,another,independent,second]);
  });

  const reported: {id:string;index:number;error?:string;events:number}[] = [];
  const step = () => queue.advance<Job>(async (tx, job) => {
    const item = job.processed + 1;
    if (job.id !== main) return;
    tx.publish({type:'bulk.completed',payload:{taskId:job.id,actorId:first,notify:false,kind:'edit',projectIds:[]}});
    if (item === 2) await tx.client.query("UPDATE item_transfer_test_effects SET label='откатить' WHERE id=1");
    await tx.client.query("UPDATE item_transfer_test_effects SET label='готово' WHERE id=$1",[item]);
  },async (tx,job,result) => {
    const processed = job.processed + 1;
    await tx.client.query(`UPDATE item_transfer_test_jobs SET processed=$2,attempts=0,state=$3,updated_at=now()
      WHERE id=$1`,[job.id,processed,processed===job.total ? 'completed' : 'running']);
    reported.push({id:job.id,index:job.processed,error:result.errorCode,events:result.events.length});
  });
  assert.equal(await step(),true);
  assert.equal(await step(),true);
  assert.deepEqual(reported.map(item => item.id),[main,independent]);
  assert.equal(await step(),true);
  assert.equal(reported.at(-1)?.id,another);

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM item_transfer_test_effects WHERE id=2 FOR UPDATE');
    assert.equal(await step(),true);
    assert.equal(reported.length,3);
    assert.equal((await db.pool.query('SELECT attempts FROM item_transfer_test_jobs WHERE id=$1',[main])).rows[0]?.attempts,1);
    await db.pool.query('UPDATE item_transfer_test_jobs SET attempts=5,ready_at=now() WHERE id=$1',[main]);
    assert.equal(await step(),true);
    assert.deepEqual(reported.at(-1),{id:main,index:1,error:'BULK_ITEM_LOCK_TIMEOUT',events:0});
    await db.pool.query('UPDATE item_transfer_test_jobs SET ready_at=now() WHERE id=$1',[main]);
    assert.equal(await step(),true);
    assert.deepEqual(reported.at(-1),{id:main,index:2,error:undefined,events:1});
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  assert.deepEqual((await db.pool.query('SELECT label FROM item_transfer_test_effects ORDER BY id')).rows,
    ['готово','заблокирована','готово'].map(label => ({label})));
  assert.equal(await step(),false);
});


test('a timed-out transfer statement rolls back its earlier writes and discards its buffered events',async t => {
  const {db,close} = await createTestServer();
  t.after(close);
  await db.pool.query('CREATE TABLE item_timeout_writes (value text)');
  const actorId = randomUUID();
  const taskId = randomUUID();
  await db.transaction(async tx => {
    const result = await attemptIssueTransfer(db,tx,async attempt => {
      await attempt.client.query("INSERT INTO item_timeout_writes VALUES ('откатить')");
      attempt.publish({type:'bulk.completed',payload:{taskId,actorId,notify:false,kind:'edit',projectIds:[]}});
      await attempt.client.query('SELECT pg_sleep(0.1)');
    },{lockMs:50,statementMs:40});
    assert.deepEqual(result,{ok:false,sqlState:'57014',inputCode:undefined});
    await tx.client.query("INSERT INTO item_timeout_writes VALUES ('сохранить')");
  });
  assert.deepEqual((await db.pool.query('SELECT value FROM item_timeout_writes')).rows,[{value:'сохранить'}]);
  assert.equal((await db.pool.query("SELECT 1 FROM outbox_events WHERE payload->>'taskId'=$1",[taskId])).rowCount,0);
});
