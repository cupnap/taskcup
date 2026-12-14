import assert from 'node:assert/strict';
import test from 'node:test';
import {holdSmtp} from './fixtures/mail-bulk';
import {claimMailDelivery,mailDeliveryClaimSql} from '../src/modules/mail/delivery-claims';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {settleMailHeads} from './fixtures/mail-heads';
import {verifiedPriorityRecipient} from './fixtures/mail-priority';
import {mailFixture} from './fixtures/mail-test';
import {releaseSmtp, queuedReset, waitForReset} from './mail-filter-reset-fixture';

type ClaimPlan = {'Node Type':string; 'Relation Name'?:string; 'Index Name'?:string; 'Actual Rows'?:number; 'Actual Loops'?:number; Plans?:ClaimPlan[]};
const planNodes = (plan:ClaimPlan):ClaimPlan[] => [plan,...(plan.Plans ?? []).flatMap(planNodes)];

test('C: reset claims use the FIFO index with 50,000 idle owners per lane',async t => {
  const f = await mailFixture(t);
  const {email} = await verifiedPriorityRecipient(f);
  await f.configureSmtp();
  await holdSmtp(f);
  const reset = await queuedReset(f,email);
  const pool = f.db.pool;
  await pool.query('ALTER TABLE mail_delivery SET (autovacuum_enabled=false)');
  await pool.query('ALTER TABLE mail_delivery_queue_heads SET (autovacuum_enabled=false)');
  let owners = 0;
  for (const count of [10_000,40_000]) {
    owners += count;
    await maintenanceTransaction(pool,async client=>{
      await client.query(`INSERT INTO mail_delivery_queue_heads(lane,queue_owner)
        SELECT lane,'user:'||gen_random_uuid()
        FROM (VALUES ('bulk'),('security'),('transactional')) lanes(lane)
        CROSS JOIN generate_series(1,$1::int)`,[count]);
      await client.query(`INSERT INTO mail_delivery(user_id,digest,verify_address,state,available_at)
        SELECT $2,lane='bulk',lane='security',CASE WHEN n%3=0 THEN 'retry' ELSE 'queued' END,
          statement_timestamp()+(1+n%5)*interval '1 hour'
        FROM (VALUES ('bulk'),('transactional'),('security')) AS variants(lane)
        CROSS JOIN generate_series(1,$1::int) n`,[count,f.member.id]);
    });
    await settleMailHeads(pool);
    for (const stats of ['stale','fresh']) {
      await t.test(owners+' idle owners per lane, '+stats+' statistics',async () => {
        if (stats==='fresh') await pool.query('ANALYZE mail_delivery,mail_delivery_queue_heads');
        await f.db.transaction(async ({client}) => {
          await client.query('SAVEPOINT explain_reset_claim');
          const {rows:[result]} = await client.query<{'QUERY PLAN':[{Plan:ClaimPlan}]}>(
            'EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) '+mailDeliveryClaimSql,[2,null,[]]);
          await client.query('ROLLBACK TO SAVEPOINT explain_reset_claim');
          const plan = planNodes(result!['QUERY PLAN'][0].Plan).filter(node => node['Actual Loops']);
          const details = JSON.stringify(plan.map(node => [node['Node Type'],node['Relation Name'],node['Index Name']]));
          assert.ok(!plan.some(node => node['Node Type']==='Seq Scan' &&
            ['mail_delivery','mail_delivery_queue_heads'].includes(node['Relation Name'] ?? '')),details);
          assert.ok(plan.some(node => node['Index Name']==='mail_delivery_queue_heads_fifo'),details);
          assert.ok(plan.some(node => node['Index Name']==='mail_delivery_pkey'),details);
          assert.ok(plan.filter(node => node['Node Type'].endsWith('Sort')).every(node => (node['Actual Rows'] ?? 0)<=1),details);
          let statements = 0;
          const observed = new Proxy(client,{
            get(target,key,receiver) {
              if (key!=='query') return Reflect.get(target,key,receiver);
              return (...args: Parameters<typeof target.query>) => {
                statements++;
                return Reflect.apply(target.query,target,args);
              };
            },
          });
          assert.equal((await claimMailDelivery<{id:string}>(observed))?.id,reset.id);
          assert.ok(statements<=5,'the claim uses a bounded number of statements');
          await client.query("UPDATE mail_delivery SET state='queued',lease_id=NULL,lease_until=NULL,claim_worker_id=NULL WHERE id=$1",[reset.id]);
        });
      });
    }
  }
  await releaseSmtp(f);
  await waitForReset(f,reset.id);
});
