import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, Page, QueryIssue} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {backfillReady, sessionCookie, tokenHash} from '../src/core';
import {Backfills} from '../src/core/backfills';
import {createTestServer, type TestDataset} from './harness';
import {response} from './issues-fixture';
import type {Pool} from 'pg';
import {perfIssues, perfProject, seedPortion} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const keys = ['WINA', 'WINB'];
const each = 100_000;
const tables = ['issues', 'query_document_issue_rows', 'issue_history', 'worklog_entries', 'worklog_estimates',
  'issue_votes', 'issue_watchers', 'issue_attachments'];
const pending = ['issue-extras.participation', 'issues.attachment_count', 'query.status_category_dates', 'worklog.entry_projects', 'worklog.issue_totals'];
const triggers = [
  ['issue_votes', 'issue_votes_count'], ['issue_watchers', 'issue_watchers_count'], ['issue_watchers', 'issue_watchers_count_insert'],
  ['issue_attachments', 'issue_attachment_count_added'],
  ['worklog_entries', 'worklog_entry_project'], ['worklog_entries', 'worklog_issue_spent_insert'], ['worklog_estimates', 'worklog_issue_estimates_insert'],
] as const;
const bases = keys.map(key => perfIssues(key, each));
const dataset: TestDataset = {
  name: 'backfillwindow2x100k',
  pendingBackfills: true,
  sources: [...bases[0]!.sources, __filename],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await pool.query(`
      CREATE FUNCTION perf_legacy_issue() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.query_status_dates_copied := false; NEW.worklog_spent_initialized := false;
        NEW.votes_count := NULL; NEW.watchers_count := NULL; NEW.attachment_count := NULL;
        NEW.created_at := '2024-01-05 08:00Z'::timestamptz + (NEW.number%200)*interval '1 day';
        RETURN NEW;
      END $$;
      CREATE TRIGGER perf_legacy_issue BEFORE INSERT ON issues FOR EACH ROW EXECUTE FUNCTION perf_legacy_issue();`);
    for (const base of bases) await base.build(pool);
    await pool.query('DROP TRIGGER perf_legacy_issue ON issues; DROP FUNCTION perf_legacy_issue()');
    await pool.query('UPDATE core_backfills SET completed_at=NULL,last_id=NULL WHERE name=ANY($1::text[])', [pending]);
    const {rows: people} = await pool.query<{id: string}>(`INSERT INTO users(name,email)
      SELECT 'Участник '||g,'upgrade-member-'||g||'@taskcup.test' FROM generate_series(1,7) g RETURNING id`);
    for (const [table, trigger] of triggers) await pool.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    for (const key of keys) {
      const project = await perfProject(pool, key);
      for (let first = 1; first <= each; first += seedPortion) {
        const bounds = [project.id, first, first + seedPortion - 1];
        // Irregular history: 1-6 status transitions per issue plus noise rows for other fields.
        await pool.query(`
          INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
          SELECT i.id,i.author_id,'statusId',to_jsonb(a.id),to_jsonb(b.id),'2024-03-01 08:00Z'::timestamptz+((i.number*7+step*13)%300)*interval '1 day'+step*interval '1 minute'
          FROM issues i CROSS JOIN LATERAL generate_series(1,1+(i.number*31)%6) step
          JOIN issue_statuses a ON a.project_id=$1 AND a.position=1+(i.number+step)%3
          JOIN issue_statuses b ON b.project_id=$1 AND b.position=1+(i.number+step+1+step%2)%3
          WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3`, bounds);
        await pool.query(`
          INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
          SELECT i.id,i.author_id,f,'"старое"','"новое"','2024-03-02 08:00Z'::timestamptz+(i.number%250)*interval '1 day'
          FROM issues i CROSS JOIN unnest(ARRAY['title','assigneeId','labels','description']) f
          WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3 AND (i.number+length(f))%3<>0`, bounds);
        await pool.query(`INSERT INTO worklog_estimates(issue_id,original_seconds,remaining_seconds)
          SELECT id,3600*(1+(number*17)%12),1800*((number*5)%7) FROM issues WHERE project_id=$1 AND number BETWEEN $2 AND $3 AND (number*11)%5<3`, bounds);
        await pool.query(`INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,comment)
          SELECT i.id,i.author_id,600*(1+(i.number*step)%17),'2024-05-01'::timestamptz+(i.number%120)*interval '1 day','Работа '||step
          FROM issues i CROSS JOIN LATERAL generate_series(1,(i.number*13)%5) step WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3`, bounds);
        await pool.query(`INSERT INTO issue_votes(issue_id,user_id)
          SELECT i.id,p.id FROM issues i CROSS JOIN unnest($4::uuid[]) WITH ORDINALITY p(id,pos)
          WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3 AND pos<=(i.number*7)%8`, [...bounds, people.map(p => p.id)]);
        await pool.query(`INSERT INTO issue_watchers(issue_id,user_id)
          SELECT i.id,p.id FROM issues i CROSS JOIN unnest($4::uuid[]) WITH ORDINALITY p(id,pos)
          WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3 AND pos<=(i.number*3)%5`, [...bounds, people.map(p => p.id)]);
        await pool.query(`INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
          SELECT gen_random_uuid(),i.id,i.author_id,'Файл '||n||'.pdf','application/pdf',100*n,false
          FROM issues i CROSS JOIN LATERAL generate_series(1,(i.number*19)%7) n WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3 AND i.number%3=0`, bounds);
      }
    }
    for (const [table, trigger] of triggers) await pool.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
  },
};

const midpoint = '80000000-0000-0000-0000-000000000000';
async function fillFirstHalf(pool: Pool) {
  // Construct the same issue-ID prefix as the batch workers. Keep the
  // production worker stopped so it cannot ANALYZE the stale fixture.
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TEMP TABLE window_filled(id uuid PRIMARY KEY) ON COMMIT PRESERVE ROWS;
      INSERT INTO window_filled SELECT id FROM issues WHERE id<'${midpoint}';
    `);
    const {rows: batches} = await client.query<{ids: string[]}>(`
      SELECT array_agg(id) AS ids FROM (
        SELECT id,(row_number() OVER (ORDER BY id)-1)/5000 AS batch FROM window_filled
      ) prefix GROUP BY batch ORDER BY batch`);
    const copied = batches.reduce((count,batch) => count + batch.ids.length,0);
    assert.ok(copied > each * 0.9 && copied < each * 1.1, 'checkpoint covers roughly half the issues');
    for (const {ids} of batches) {
      await client.query(`
        UPDATE issues i SET query_status_dates_copied=true, query_status_entered_at=d.entered_at,
          status_category_changed_at=d.category_changed_at,
          votes_count=(SELECT count(*) FROM issue_votes v WHERE v.issue_id=i.id),
          watchers_count=(SELECT count(*) FROM issue_watchers w WHERE w.issue_id=i.id),
          attachment_count=(SELECT count(*) FROM issue_attachments a WHERE a.issue_id=i.id),
          worklog_spent_initialized=true,worklog_original=e.original_seconds,
          worklog_remaining=e.remaining_seconds,
          worklog_spent=(SELECT sum(seconds) FROM worklog_entries w WHERE w.issue_id=i.id)
        FROM unnest($1::uuid[]) batch(id)
        LEFT JOIN query_legacy_status_dates($1::uuid[]) d ON d.issue_id=batch.id
        LEFT JOIN worklog_estimates e ON e.issue_id=batch.id
        WHERE i.id=batch.id`, [ids]);
    }
    await client.query(`
      UPDATE worklog_entries w SET project_id=i.project_id FROM issues i
        WHERE i.id=w.issue_id AND w.id<'${midpoint}';
    `);
    await client.query(`
      UPDATE core_backfills SET last_id=CASE WHEN name='worklog.entry_projects' THEN (
        SELECT id FROM worklog_entries WHERE id<'${midpoint}' ORDER BY id DESC LIMIT 1
      ) ELSE (
        SELECT id FROM window_filled ORDER BY id DESC LIMIT 1
      ) END WHERE name=ANY($1::text[]);
    `, [pending]);
    await client.query('DROP TABLE window_filled');
  } finally {
    client.release();
  }
}

const scenarios = [
  ['status date in one project', 'project = WINA AND statusCategoryChangedDate <= "2024-09-01" ORDER BY statusCategoryChangedDate ASC'],
  ['status date and votes across projects', 'statusCategoryChangedDate >= "2024-12-01" AND votes > 3 ORDER BY statusCategoryChangedDate DESC'],
  ['worklogs in one project', 'project = WINA AND timeSpent > 2h ORDER BY originalEstimate DESC'],
  ['work ratio across projects', 'NOT timeSpent IS EMPTY AND workRatio > 50 ORDER BY workRatio DESC'],
  ['votes in one project', 'project = WINA AND votes = 0 ORDER BY created DESC'],
  ['watchers and attachments in one project', 'project = WINB AND watchers < 2 ORDER BY watchers DESC, attachments ASC'],
  ['attachments in one project', 'project = WINB AND attachments IS NOT EMPTY ORDER BY attachments DESC'],
] as const;

type SearchPage = Page<QueryIssue> & {count: number};
function p95(samples: number[]) {
  return samples.sort((a,b) => a-b)[Math.ceil(samples.length * 0.95) - 1]!;
}

for (const mode of perfStatsModes()) test('TQL and issue detail on two projects with 200,000 issues during backfill (' + mode + ')', async t => {
  const {db, base: address, close} = await createTestServer(async () => {
    const app = await createApp();
    await app.get(Backfills).onModuleDestroy();
    return app;
  }, dataset);
  t.after(close);
  const [a,b] = [await perfProject(db.pool, keys[0]!), await perfProject(db.pool, keys[1]!)];
  assert.equal(a.lastNumber, each);
  assert.equal(b.lastNumber, each);
  assert.equal(a.ownerId,b.ownerId, 'the same search actor must reach both projects');
  const token = randomBytes(32).toString('hex');
  await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [a.ownerId,tokenHash(token)]);
  const headers = {cookie: sessionCookie + '=' + token};
  const failures: string[] = [];
  const expected = new Map<string,{count: number;items: QueryIssue[]}>();
  for (const phase of ['pending','halfway']) {
    if (phase === 'halfway') await fillFirstHalf(db.pool);
    await analyzePerfTables(db.pool, mode, tables);
    const {rows} = await db.pool.query<{name:string; last_id:string|null}>(
      'SELECT name,last_id FROM core_backfills WHERE name=ANY($1::text[]) AND completed_at IS NULL', [pending],
    );
    assert.equal(rows.length,pending.length);
    for (const job of rows) {
      assert.equal(backfillReady(job.name),false,job.name);
      assert.equal(Boolean(job.last_id),phase === 'halfway',job.name);
    }
    for (let run = 1; run <= 3; run++) {
      for (const [label,q] of scenarios) {
        const path = address + '/query/search?' + new URLSearchParams({q,limit:'50',columns:'timeSpent,workRatio,attachments'});
        const samples: number[] = [];
        for (let index = 0; index < 23; index++) {
          const started = performance.now();
          const page = await response<SearchPage>(await fetch(path,{headers}),200);
          if (index >= 3) samples.push(performance.now()-started);
          assert.equal(page.items.length,50,label);
          assert.ok(page.count > 50 && page.nextCursor,label);
          if (index === 0) {
            const next = await response<SearchPage>(await fetch(path + '&cursor=' + encodeURIComponent(page.nextCursor),{headers}),200);
            assert.equal(next.count,page.count,label);
            assert.equal(next.items.length,50,label);
            const first = new Set(page.items.map(({id}) => id));
            assert.ok(next.items.every(({id}) => !first.has(id)),label);
            for (const [suffix,data] of [['',page],[' next',next]] as const) {
              const snapshot = {count:data.count,items:data.items};
              if (phase === 'pending' && run === 1) expected.set(label + suffix,snapshot);
              else assert.deepEqual(snapshot,expected.get(label + suffix),label + suffix);
            }
          }
        }
        const ms = p95(samples);
        t.diagnostic(`${phase} run ${run} ${label} p95 ${ms.toFixed(2)} ms`);
        if (ms > 300) failures.push(`${phase} run ${run} ${label}: ${ms.toFixed(2)} ms`);
      }
      const samples: number[] = [];
      for (let index = 0; index < 23; index++) {
        const started = performance.now();
        const card = await response<Issue>(await fetch(address + '/issues/WINA-99999',{headers}),200);
        if (index >= 3) samples.push(performance.now()-started);
        assert.equal(card.key,'WINA-99999');
        assert.equal(card.extensions?.attachments,6);
        assert.equal(card.extensions?.timeSpent,10_200);
      }
      const ms = p95(samples);
      t.diagnostic(`${phase} run ${run} issue detail p95 ${ms.toFixed(2)} ms`);
      if (ms >= 100) failures.push(`${phase} run ${run} issue detail: ${ms.toFixed(2)} ms`);
    }
  }
  assert.deepEqual(failures,[]);
});
