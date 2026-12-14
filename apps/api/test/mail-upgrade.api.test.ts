import assert from 'node:assert/strict';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import type {Pool} from 'pg';
import {claimMailDelivery, mailQueueOwnersBackfill} from '../src/modules/mail/delivery-claims';
import '../src/modules/mail/queue-backfill';
import {backfillFixture} from './backfill-fixture';
import {settleMailHeads} from './fixtures/mail-heads';

// Mail queued before the dispatch owners existed: every lane and state, plus a subscription
// letter whose recipient differs from the subscription owner.
async function legacyMail(pool: Pool) {
  const {rows: people} = await pool.query<{id: string}>(`INSERT INTO users(email,name,language,time_zone)
    SELECT 'smena-'||n||'@taskcup.test','Диспетчер смены '||n,'ru','Europe/Athens' FROM generate_series(1,24) n RETURNING id`);
  const ids = people.map(({id}) => id);
  const {rows: [project]} = await pool.query<{id: string}>(
    "INSERT INTO projects(key,name,lead_id) VALUES ('PORT','Портовые накладные',$1) RETURNING id", [ids[0]]);
  const item = JSON.stringify([{kind: 'updated', fields: ['title'], projectId: project!.id, at: '2026-11-30T05:00:00Z'}]);
  await pool.query(`INSERT INTO mail_delivery(user_id,items,state,attempts,available_at,lease_id,lease_until,completed_at)
    SELECT u,$2::jsonb,(ARRAY['queued','retry','preparing','sending','queued','retry','queued','failed','sent'])[1+n%9],
      CASE WHEN n%9 IN (1,2,3,5,7) THEN 1 ELSE 0 END,
      CASE WHEN n%9=4 THEN now()+interval '1 hour' WHEN n%9=6 THEN 'infinity' ELSE now()-(n||' seconds')::interval END,
      CASE WHEN n%9 IN (2,3) THEN gen_random_uuid() END,CASE WHEN n%9 IN (2,3) THEN now()+interval '1 hour' END,
      CASE WHEN n%9 IN (7,8) THEN now() END
    FROM unnest($1::uuid[]) WITH ORDINALITY p(u,n)`, [ids, item]);
  await pool.query(`INSERT INTO mail_delivery(user_id,digest,group_key,available_at)
    SELECT id,true,id::text||':daily:2026-11-30',now()-interval '1 minute' FROM unnest($1::uuid[]) id`, [ids.slice(0, 6)]);
  await pool.query(`INSERT INTO mail_delivery(user_id,test_to,available_at)
    SELECT id,'Проверка связи <svyaz@taskcup.test>',now()-interval '30 seconds' FROM unnest($1::uuid[]) id`, [ids.slice(6, 12)]);
  await pool.query(`INSERT INTO mail_delivery(user_id,security_kind,security_address_hash,security_address_verified_at,available_at)
    SELECT id,'password-reset',encode(sha256(convert_to(id::text,'UTF8')),'hex'),now(),now()-interval '2 seconds'
    FROM unnest($1::uuid[]) id`, [ids.slice(12, 14)]);
  await pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1', [ids[20]]);
  await pool.query(`INSERT INTO mail_delivery(user_id,notice_owner_id,notice_template,notice_reference,notice_verified_at,available_at)
    SELECT $1,$2,'query.filter-subscription','Ночные накладные',(SELECT verified_at FROM mail_verified_addresses WHERE user_id=$1),
      now()-interval '5 seconds'`, [ids[20], ids[21]]);
}

const expectedHeads = `SELECT DISTINCT ON (queue_owner,lane) lane,queue_owner,id AS delivery_id FROM (
    SELECT queue_owner,mail_queue_lane(notice_owner_id,digest,bulk_project_id,security_kind,verify_address) AS lane,id,available_at
    FROM mail_delivery WHERE state IN ('queued','retry') AND available_at<'infinity'
  ) pending ORDER BY queue_owner,lane,available_at,id`;

test('the upgrade leaves waiting mail to a background fill, and the queue serves it before and after', async t => {
  const fixture = await backfillFixture(t, '3470', legacyMail);
  const {pool} = fixture.db;
  const waiting = async () => (await pool.query<{owned: number; legacy: number}>(`SELECT
      count(*) FILTER (WHERE queue_owner IS NOT NULL)::int AS owned,count(*) FILTER (WHERE queue_owner IS NULL)::int AS legacy
    FROM mail_delivery WHERE state IN ('queued','retry')`)).rows[0]!;
  assert.deepEqual(await waiting(), {owned: 0, legacy: 29});
  assert.equal((await fixture.progress(mailQueueOwnersBackfill))?.completed, false);
  assert.equal((await pool.query('SELECT FROM mail_delivery_queue_heads')).rowCount, 0);

  const client = await pool.connect();
  try {
    const {rows: [oldest]} = await pool.query<{id: string}>(`SELECT id FROM mail_delivery
      WHERE state IN ('queued','retry') AND available_at<=now() ORDER BY available_at,id LIMIT 1`);
    const legacyClaim = await claimMailDelivery<{id: string; queue_owner: string | null}>(client);
    assert.equal(legacyClaim?.id, oldest!.id, 'waiting mail must stay deliverable until the fill completes');
    assert.ok(legacyClaim?.queue_owner, 'a claimed legacy letter gets its owner');
    await client.query("UPDATE mail_delivery SET state='sent',completed_at=now() WHERE id=$1", [legacyClaim.id]);

    await fixture.fill(mailQueueOwnersBackfill, fixture.worker());
    assert.deepEqual(await waiting(), {owned: 28, legacy: 0});
    const {rows: [subscription]} = await pool.query<{queue_owner: string; user_id: string; notice_owner_id: string}>(
      'SELECT queue_owner,user_id,notice_owner_id FROM mail_delivery WHERE notice_owner_id IS NOT NULL');
    assert.equal(subscription!.queue_owner, 'user:' + subscription!.notice_owner_id);
    await settleMailHeads(pool);
    const {rows: heads} = await pool.query(`SELECT lane,queue_owner,delivery_id FROM mail_delivery_queue_heads
      WHERE delivery_id IS NOT NULL ORDER BY queue_owner,lane`);
    assert.deepEqual(heads, (await pool.query(expectedHeads)).rows);

    const {rows: [due]} = await pool.query<{n: number}>(
      "SELECT count(*)::int AS n FROM mail_delivery WHERE state IN ('queued','retry') AND available_at<=now()");
    const lanes: string[] = [];
    for (;;) {
      const job = await claimMailDelivery<{id: string; security_kind: string | null; digest: boolean}>(client);
      if (!job) break;
      lanes.push(job.security_kind ? 'security' : job.digest ? 'bulk' : 'other');
      await client.query("UPDATE mail_delivery SET state='sent',completed_at=now() WHERE id=$1", [job.id]);
    }
    assert.equal(lanes.length, due!.n);
    assert.deepEqual(lanes.slice(0, 2), ['security', 'security']);
  } finally { client.release(); }
});

// A concurrent index build commits the migrations before it while live replicas keep writing.
async function firstQueueIndexBuild() {
  const files = (await readdir(join(__dirname, '../migrations/mail'))).sort();
  return files.find(file => file >= '3470' && file.endsWith('_concurrent.sql'))!.slice(0, 4);
}

test('a letter written while the dispatch indexes build is dispatched after the upgrade', async t => {
  let reset = '';
  const fixture = await backfillFixture(t, await firstQueueIndexBuild(), async pool => {
    const {rows: [user]} = await pool.query<{id: string}>(`INSERT INTO users(email,name,language)
      VALUES ('dezhurny@taskcup.test','Дежурный диспетчер','ru') RETURNING id`);
    reset = (await pool.query<{id: string}>(`INSERT INTO mail_delivery(user_id,security_kind,security_address_hash,
        security_address_verified_at,available_at)
      VALUES ($1,'password-reset',encode(sha256(convert_to($2,'UTF8')),'hex'),now(),now()-interval '2 seconds') RETURNING id`,
    [user!.id, 'dezhurny@taskcup.test'])).rows[0]!.id;
    const pending = await pool.query(`SELECT FROM mail_delivery_head_refreshes r
      JOIN mail_delivery d ON d.queue_owner=r.queue_owner WHERE d.id=$1 AND r.lane='security'`, [reset]);
    assert.equal(pending.rowCount, 1, 'enqueue leaves a refresh for the worker while the index builds');
  });
  const {pool} = fixture.db;
  await fixture.fill(mailQueueOwnersBackfill, fixture.worker());
  const client = await pool.connect();
  try {
    assert.equal((await claimMailDelivery<{id: string}>(client))?.id, reset);
  } finally { client.release(); }
});
