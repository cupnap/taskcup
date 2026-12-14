import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Client } from 'pg';
import { test } from 'node:test';
import { defaultMailPreferences, type DeliveredEvent } from '@taskcup/shared';
import { createApp } from '../src/bootstrap';
import { MailEnqueue, mailEnqueueBatchSize } from '../src/modules/mail/enqueue';
import { NotificationDelivery } from '../src/modules/notifications';
import { mailFixture } from './fixtures/mail-test';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const people = 500;
const events = 10_000;
const wave = 500;
const samples = [1,2,3].filter(run => !process.env.MAIL_DIGEST_SAMPLE || run === Number(process.env.MAIL_DIGEST_SAMPLE));
assert.ok(samples.length, 'MAIL_DIGEST_SAMPLE must be 1, 2 or 3');
const tables = ['users','project_members','issue_watchers','mail_preferences','mail_delivery','mail_source_events','mail_digest_items'];

for (const mode of perfStatsModes()) {
  test('Digest appends 10,000 events for 500 recipients with bounded per-event cost (' + mode + ')', async t => {
    for (const run of samples) {
      await t.test('sample ' + run,{timeout: 1_200_000},async sample => {
        const f = await mailFixture(sample,async () => {
          const app = await createApp();
          app.get(MailEnqueue).onModuleInit = () => undefined;
          app.get(NotificationDelivery).onModuleInit = () => undefined;
          return app;
        });
        const issue = await f.issue('Консолидированная накладная для склада №17');
        const {pool} = f.db;
        await f.configureSmtp();
        await disablePerfAutoAnalyze(pool,tables);
        await pool.query('ANALYZE ' + tables.join(','));
        await pool.query(`WITH people AS (
          INSERT INTO users(name,email)
          SELECT 'Сотрудник склада '||n,'digest-'||n||'@taskcup.test' FROM generate_series(1,$4::int) n RETURNING id
        ), enrolled AS (
          INSERT INTO project_members(project_id,user_id,role) SELECT $1,id,'member' FROM people
        ), watched AS (
          INSERT INTO issue_watchers(issue_id,user_id) SELECT $2,id FROM people
        )
        INSERT INTO mail_preferences(user_id,enabled,digest,events) SELECT id,true,'daily',$3 FROM people`,
        [f.main.id,issue.id,defaultMailPreferences.events,people]);
        await analyzePerfTables(pool,mode,tables);
        const payload = {projectId:f.main.id,issueId:issue.id,actorId:f.admin.id,fields:['title']};
        const {rows:sources} = await pool.query<{id:string}>(`INSERT INTO outbox_events(type,payload)
          SELECT 'issue.updated',$1::jsonb FROM generate_series(1,$2::int) RETURNING id`,[payload,events]);
        const enqueue = f.app.get(MailEnqueue);
        const timings: number[] = [];
        const measuring = new AsyncLocalStorage<boolean>();
        let statements = 0;
        let batches = 0;
        const query = Client.prototype.query;
        Client.prototype.query = function(this: Client, ...args: unknown[]): unknown {
          if (measuring.getStore()) statements++;
          return Reflect.apply(query, this, args) as unknown;
        } as typeof query;
        sample.after(() => { Client.prototype.query = query; });
        for (let first = 0; first < events; first += wave) {
          const started = performance.now();
          for (let start = first; start < first + wave; start += mailEnqueueBatchSize) {
            const batch = sources.slice(start, Math.min(first + wave, start + mailEnqueueBatchSize))
              .map(({id}): DeliveredEvent => ({id, type:'issue.updated', payload}));
            await measuring.run(true, () => enqueue.enqueueBatch(batch));
            batches++;
          }
          timings.push((performance.now() - started) / wave);
          if (first === 0 || first === 4500) await analyzePerfTables(pool,mode,tables);
        }
        const {rows:[result]} = await pool.query<{deliveries:number; items:number; untouched:boolean}>(`
          SELECT count(*)::int AS deliveries,(SELECT count(*)::int FROM mail_digest_items) AS items,
            bool_and(items='[]'::jsonb) AS untouched FROM mail_delivery WHERE digest`);
        assert.deepEqual(result,{deliveries:people,items:people*events,untouched:true});
        function median(rates: number[]) { return rates.sort((a,b) => a-b)[Math.floor(rates.length/2)]!; }
        const early = median(timings.slice(1,6));
        const late = median(timings.slice(-5));
        const elapsed = timings.reduce((sum, ms) => sum + ms * wave, 0);
        sample.diagnostic(`${mode} #${run}: ${result!.items} items in ${(elapsed / 1000).toFixed(2)} s, ${statements} SQL statements in ${batches} batches`);
        sample.diagnostic(`early ${early.toFixed(2)} ms/event, late ${late.toFixed(2)} ms/event (${(late/early).toFixed(2)}×)`);
        assert.ok(statements <= 14 * batches, 'Digest must append a batch of events with bounded SQL round trips');
        assert.ok(late <= early * 1.75, 'Digest enqueue became slower as the digest grew');
      });
    }
  });
}
