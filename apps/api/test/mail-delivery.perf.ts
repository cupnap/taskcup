import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';
import { eventually, mailFixture } from './fixtures/mail-test';
import { readMailbox } from './fixtures/greenmail';

const issueCount = 40;
const eventCount = 1000;
const tables = [
  'users', 'issues', 'issue_watchers', 'mail_preferences', 'mail_source_events', 'mail_delivery',
  'notification_state', 'notifications', 'notification_changes', 'outbox_events',
];

function percentile(scores: number[], proportion: number) {
  return scores.sort((a, b) => a - b)[Math.ceil(scores.length * proportion) - 1]!;
}

for (const mode of perfStatsModes()) {
  test('GreenMail sends 1,000 events in one delivery per recipient and issue, p95 ≤ 150 s (' + mode + ')', async t => {
    for (let run = 1; run <= 3; run++) {
      await t.test('sample ' + run, {timeout: 220_000}, async sample => {
        const f = await mailFixture(sample);
        const seed = await f.issue('Сводная накладная для склада №17');
        const {pool} = f.db;
        await eventually(async () => {
          const {rowCount} = await pool.query(`SELECT 1 FROM outbox_consumers c JOIN outbox_events e ON e.payload->>'issueId'=$1
            WHERE c.consumer='mail.enqueue' AND e.type='issue.created' AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`, [seed.id]);
          return rowCount ? true : undefined;
        }, 'The seed event was not checkpointed before enabling mail');

        await disablePerfAutoAnalyze(pool, tables);
        await pool.query('ANALYZE ' + tables.join(','));
        await pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,author_id,assignee_id)
          SELECT i.project_id,n,i.type_id,i.status_id,i.priority_id,
            'Сортировка транспортных документов, линия '||n,
            repeat('При закрытии смены передать документы оператору выдачи. ',4),i.author_id,i.assignee_id
          FROM issues i CROSS JOIN generate_series(2,4201) n WHERE i.id=$1`, [seed.id]);
        await pool.query(`INSERT INTO mail_delivery(user_id,issue_id,state,created_at,completed_at)
          SELECT $1,i.id,'sent',statement_timestamp() - i.number * interval '5 minutes',
           statement_timestamp() - i.number * interval '5 minutes'
          FROM issues i WHERE i.project_id=$2 AND i.number>$3`, [f.member.id, f.main.id, issueCount]);
        const people = [f.member];
        for (let n = 1; n < 6; n++) people.push(await f.user('Наблюдатель склада ' + n));
        const recipients = people.map(person => person.id);
        await pool.query(`INSERT INTO project_members SELECT $1, id,'member'
          FROM unnest($2::uuid[]) id ON CONFLICT DO NOTHING`,[f.main.id,recipients]);
        const inboxes = await Promise.all(people.map(person => f.recipient(person)));
        await f.configureSmtp();
        const {rows: issues} = await pool.query<{id: string}>(`
          SELECT id FROM issues WHERE project_id=$1 AND number<=$2 ORDER BY number`, [f.main.id, issueCount],
        );
        assert.equal(issues.length, issueCount);
        await pool.query(`INSERT INTO issue_watchers(issue_id,user_id)
          SELECT i,u FROM unnest($1::uuid[]) i CROSS JOIN unnest($2::uuid[]) u ON CONFLICT DO NOTHING`,
        [issues.map(issue => issue.id),recipients]);
        await analyzePerfTables(pool, mode, tables);

        const started = performance.now();
        for (let ordinal = 0; ordinal < eventCount; ordinal++) {
          await f.db.transaction(async tx => tx.publish({
            type:'issue.updated',
            payload:{projectId:f.main.id,issueId:issues[ordinal % issueCount]!.id,actorId:f.admin.id,
              fields:ordinal % 4 === 0 ? ['labels'] : ['title']},
          }));
          const rest = started + (ordinal + 1) * 60 - performance.now();
          if (rest > 0) await delay(rest);
        }
        const expected = eventCount * people.length;
        const sent = await eventually(async () => {
          const {rows} = await pool.query<{id: string; user_id: string; issue_id: string; delays: number[]}>(`
            SELECT d.id,d.user_id,d.issue_id,array_agg(extract(epoch FROM (d.completed_at-(item->>'at')::timestamptz))::float8) AS delays
            FROM mail_delivery d CROSS JOIN LATERAL jsonb_array_elements(d.items) item
            WHERE d.user_id=ANY($1::uuid[]) AND d.issue_id=ANY($2::uuid[]) AND d.state='sent'
            GROUP BY d.id ORDER BY d.id`, [recipients, issues.map(item => item.id)],
          );
          return rows.reduce((total, row) => total + row.delays.length, 0) >= expected ? rows : undefined;
        }, 'The SMTP receiver did not accept every event by the deadline', 100_000);
        const elapsed = sent.flatMap(row => row.delays);
        assert.equal(elapsed.length, expected);
        assert.equal(sent.length, issueCount * people.length);
        assert.equal(new Set(sent.map(row => row.user_id + ':' + row.issue_id)).size, sent.length);
        for (const [i,inbox] of inboxes.entries()) {
          const messages = await readMailbox(inbox);
          assert.equal(messages.length, issueCount);
          assert.deepEqual(messages.map(message => message.messageId).sort(),
            sent.filter(row => row.user_id === recipients[i]).map(row => '<taskcup.' + row.id + '@taskcup.invalid>').sort());
        }
        const p95 = percentile(elapsed, 0.95);
        const max = Math.max(...elapsed);
        sample.diagnostic(`${mode} #${run}: ${eventCount} events, ${sent.length} emails, p95 ${p95.toFixed(3)} s, max ${max.toFixed(3)} s`);
        assert.ok(p95 <= 150, 'SMTP delivery p95 was ' + p95 + ' seconds');
      });
    }
  });
}
