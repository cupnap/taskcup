import assert from 'node:assert/strict';
import test from 'node:test';
import {priorityQueueTables, requestPriorityMail, seedDigestBacklog, verifiedPriorityRecipient} from './fixtures/mail-priority';
import {eventually, mailFixture} from './fixtures/mail-test';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const owners = 1000;
const perOwner = 32;
const budgetMs = 5000;

for (const mode of perfStatsModes()) {
  test('transactional SMTP delivery within five seconds with 1,000 × 32 ready digests ('+mode+')',async t => {
    for (let run=1;run<=3;run++) await t.test('sample '+run,async sample => {
      const f = await mailFixture(sample);
      const {pool} = f.db;
      const inbox = await verifiedPriorityRecipient(f);
      await disablePerfAutoAnalyze(pool,priorityQueueTables);
      await pool.query('ANALYZE '+priorityQueueTables.join(','));
      await seedDigestBacklog(f,owners,perOwner);
      const {rows:[seed]} = await pool.query<{total:number;owners:number}>(`SELECT count(*)::int AS total,
        count(DISTINCT notice_owner_id)::int AS owners FROM mail_delivery WHERE state='queued' AND notice_owner_id IS NOT NULL`);
      assert.deepEqual(seed,{total:owners*perOwner,owners});
      await analyzePerfTables(pool,mode,priorityQueueTables);
      await f.configureSmtp();
      await eventually(async () => (await pool.query(`SELECT 1 FROM mail_delivery
        WHERE notice_owner_id IS NOT NULL AND state='sent' LIMIT 1`)).rowCount ? true : undefined,'no bulk digest was accepted by SMTP');
      for (const kind of ['issue notification','password reset'] as const) {
        const started = performance.now();
        await requestPriorityMail(f,kind,inbox.email);
        const match = kind==='issue notification' ? 'issue_id IS NOT NULL' : "security_kind='password-reset'";
        await eventually(async () => (await pool.query(`SELECT 1 FROM mail_delivery
          WHERE user_id=$1 AND state='sent' AND ${match}`,[f.member.id])).rowCount ? true : undefined,
        kind+' did not reach SMTP within five seconds',budgetMs);
        const elapsed = performance.now()-started;
        sample.diagnostic(`${mode} #${run}: ${kind} accepted after ${elapsed.toFixed(1)} ms with ${seed.total} digests seeded`);
        assert.ok(elapsed<=budgetMs,kind+' took '+elapsed.toFixed(1)+' ms');
      }
    });
  });
}
