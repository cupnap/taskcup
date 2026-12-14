import assert from 'node:assert/strict';
import test from 'node:test';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {pendingBulkSourcesSql,publishBulkReceiptsSql} from '../src/modules/mail/bulk-enqueue';
import {mailFixture} from './fixtures/mail-test';

type Plan = {'Node Type':string; 'Relation Name'?:string; 'Index Name'?:string; Plans?:Plan[]};
const nodes = (plan:Plan):Plan[] => [plan,...(plan.Plans ?? []).flatMap(nodes)];

test('bulk staging and publication seek by source with stale and fresh statistics',async t => {
  const {db:{pool}} = await mailFixture(t);
  await maintenanceTransaction(pool,client=>client.query(`ALTER TABLE mail_bulk_projections SET (autovacuum_enabled=false);
    ALTER TABLE mail_source_events SET (autovacuum_enabled=false);
    INSERT INTO mail_bulk_projections(source_id,event_id,staged_at)
    SELECT md5('Складская сверка '||(n/100+n%5))::uuid,gen_random_uuid(),now()-n*interval '2 seconds'
    FROM generate_series(1,200000) n;
    INSERT INTO mail_source_events(event_id,received_at)
    SELECT gen_random_uuid(),now()-n*interval '5 seconds' FROM generate_series(1,200000) n`));
  const {rows:[source]} = await pool.query<{id:string}>(
    `INSERT INTO outbox_events(id,type,payload) VALUES (md5('Складская сверка 800')::uuid,'test.bulk-plan','{}') RETURNING id`);
  const {rows} = await pool.query<{event_id:string}>(
    'SELECT event_id FROM mail_bulk_projections WHERE source_id=$1 ORDER BY event_id',[source!.id]);
  const eventIds = rows.map(row => row.event_id);
  const portion = eventIds.slice(0,50);
  assert.equal(portion.length,50);
  const paths = [
    {label:'route',sql:pendingBulkSourcesSql,args:[source!.id,portion,portion.map(() => null)],receiptIndex:true},
    {label:'publish',sql:publishBulkReceiptsSql,args:[source!.id,eventIds],receiptIndex:false},
  ];
  for (const stats of ['stale','fresh']) {
    if (stats==='fresh') await pool.query('ANALYZE mail_bulk_projections,mail_source_events');
    for (const {label,sql,args,receiptIndex} of paths) {
      const {rows:[result]} = await pool.query<{'QUERY PLAN':[{Plan:Plan}]}>('EXPLAIN (FORMAT JSON) '+sql,args);
      const steps = nodes(result!['QUERY PLAN'][0].Plan);
      const indexes = steps.flatMap(step => step['Index Name'] ?? []);
      t.diagnostic(stats+' '+label+': '+indexes.join(', '));
      assert.ok(indexes.includes('mail_bulk_projections_pkey'));
      if (receiptIndex) assert.ok(indexes.includes('mail_source_events_pkey'));
      assert.ok(!steps.some(step => step['Node Type']==='Seq Scan' &&
        ['mail_bulk_projections','mail_source_events'].includes(step['Relation Name'] ?? '')));
    }
  }
});
