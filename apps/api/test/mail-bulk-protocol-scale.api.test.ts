import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {MailRetention} from '../src/modules/mail/retention';
import {mailFixture} from './fixtures/mail-test';

type Plan = {'Node Type':string;'Index Name'?:string;Plans?:Plan[]};
const flatten = (root:Plan):Plan[] => [root,...(root.Plans ?? []).flatMap(flatten)];

test('retention drains abandoned portions in batches and leaves fresh work',async t => {
  const f = await mailFixture(t);
  const pool = f.db.pool;
  const retention = f.app.get(MailRetention);
  const {rows:[data]} = await pool.query<{expired:string;live:string}>(`
    SELECT gen_random_uuid() AS expired,gen_random_uuid() AS live`);
  assert.ok(data);
  await maintenanceTransaction(pool,client=>client.query(`
    ALTER TABLE mail_bulk_projections SET (autovacuum_enabled=false);
    INSERT INTO mail_bulk_projections(source_id,event_id,staged_at)
      SELECT md5('Склад '||(n/100+n%5))::uuid,gen_random_uuid(),now()-n*interval '2 seconds'
      FROM generate_series(1,200000) n`));
  await pool.query(`INSERT INTO mail_bulk_projections(source_id,event_id,staged_at)
    SELECT $1::uuid,gen_random_uuid(),now()-interval '8 days' FROM generate_series(1,1002)
    UNION ALL SELECT $2::uuid,gen_random_uuid(),now() FROM generate_series(1,4)`,[data.expired,data.live]);
  const text = await readFile(join(__dirname,'../src/modules/mail/retention.ts'),'utf8');
  const sql = text.match(/DELETE FROM mail_bulk_projections[\s\S]*?;/)?.[0];
  assert.ok(sql);
  for (const stats of ['stale','fresh']) {
    if (stats==='fresh') await pool.query('ANALYZE mail_bulk_projections');
    const {rows:[explain]} = await pool.query<{'QUERY PLAN':[{Plan:Plan}]}>('EXPLAIN (FORMAT JSON) '+sql);
    const plan = flatten(explain!['QUERY PLAN'][0].Plan);
    t.diagnostic(stats+' retention '+plan.map(node=>node['Index Name'] ?? node['Node Type']).join(', '));
    assert.ok(plan.some(node=>node['Index Name']==='mail_bulk_projections_age'));
    assert.ok(!plan.some(node=>node['Node Type']==='Seq Scan' || node['Node Type']==='Sort'));
  }
  const count = async (id:string) => (await pool.query('SELECT FROM mail_bulk_projections WHERE source_id=$1',[id])).rowCount;
  const busy = await pool.connect();
  try {
    await busy.query('BEGIN');
    await busy.query('SELECT FROM mail_bulk_projections WHERE source_id=$1 LIMIT 1 FOR UPDATE',[data.expired]);
    assert.equal(await retention.purge(),1000);
    assert.equal(await count(data.expired),2);
    assert.equal(await retention.purge(),1);
    assert.equal(await count(data.expired),1);
  } finally {
    await busy.query('ROLLBACK');
    busy.release();
  }
  assert.equal(await retention.purge(),1);
  assert.equal(await count(data.expired),0);
  assert.equal(await count(data.live),4);
  t.diagnostic('1,002 expired rows removed in 1,000 + 1 + 1; four fresh rows retained');
});
