import assert from 'node:assert/strict';
import test from 'node:test';
import {claimMailDelivery} from '../src/modules/mail/delivery-claims';
import {requestPriorityMail,verifiedPriorityRecipient} from './fixtures/mail-priority';
import {eventually,mailFixture} from './fixtures/mail-test';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;
const holdSmtp = (f:Fixture) => f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '1 hour'");
const releaseSmtp = (f:Fixture) => f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');

async function queuedReset(f:Fixture,email:string) {
  await requestPriorityMail(f,'password reset',email);
  return eventually(async () => (await f.db.pool.query<{id:string}>(
    "SELECT id FROM mail_delivery WHERE user_id=$1 AND security_kind='password-reset'",[f.member.id])).rows[0],
  'password reset did not queue');
}

const waitForReset = (f:Fixture,id:string) => eventually(async () => (await f.db.pool.query(
  "SELECT FROM mail_delivery WHERE id=$1 AND state='sent'",[id])).rowCount===1 || undefined,
'password reset did not reach SMTP within five seconds',5000);

test('C: reset claims stay under 50 ms with 50,000 idle dispatch owners per mail lane',async t => {
  const f = await mailFixture(t);
  const {email} = await verifiedPriorityRecipient(f);
  await f.configureSmtp();
  await holdSmtp(f);
  const reset = await queuedReset(f,email);
  const samples = async () => {
    const times:number[] = [];
    for (let sample=0;sample<5;sample++) {
      const client = await f.db.pool.connect();
      try {
        await client.query('BEGIN');
        const started = performance.now();
        const claim = await claimMailDelivery<{id:string}>(client);
        times.push(performance.now()-started);
        assert.equal(claim?.id,reset.id);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
    return times;
  };
  t.diagnostic('baseline claim ms: '+(await samples()).map(time=>time.toFixed(1)).join(', '));
  for (const count of [10_000,40_000]) {
    await f.db.pool.query(`INSERT INTO mail_delivery_queue_heads(lane,queue_owner)
      SELECT lane,'user:'||gen_random_uuid()
      FROM (VALUES ('bulk'),('security'),('transactional')) lanes(lane)
      CROSS JOIN generate_series(1,$1::int) n`,[count]);
    await f.db.pool.query('ANALYZE mail_delivery_queue_heads');
    const times = await samples();
    t.diagnostic('claim ms after adding '+count+' idle owners per lane: '+times.map(time=>time.toFixed(1)).join(', '));
    assert.ok(Math.max(...times)<50,'claim exceeded 50 ms');
  }
  await releaseSmtp(f);
  await waitForReset(f,reset.id);
});
