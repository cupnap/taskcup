import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {backfillReady} from '../src/core';
import {forgetCompletedBackfills} from '../src/core/backfill-readiness';
import {Backfills} from '../src/core/backfills';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze} from './perf-stats';
import {pendingWork, planOf, planProblems} from './links-plan';
import {captureStatements} from './query-plan-inspection';

// Upgrade window: the remote links of 200,000 issues predate the stored counts and links.remote_counts has not run.
// Selective searches probe pending counts by issue ID. Wide searches read pending counts as a set.
const issueCount = 200_000;
const job = 'links.remote_counts';
const tables = ['issues', 'issue_remote_links', 'links_pending_counts'];

const dataset: TestDataset = {
  name: 'linksplanwindow' + issueCount,
  sources: [__filename, ...perfSources],
  pendingBackfills: true,
  async build(pool: Pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await seedPerfIssues(pool, 'WIN', issueCount, {analyze: false});
    await seedPerfIssues(pool, 'SML', 300, {analyze: false});
    const client = await pool.connect();
    try {
      await client.query("SET transaction_timeout='15min'");
      await client.query("SET statement_timeout='15min'");
      await client.query(`INSERT INTO issue_remote_links(issue_id,global_id,data,kind,display,counted)
        SELECT i.id,'carrier::' || i.number || '::' || c,
          jsonb_build_object('object',jsonb_build_object('url','https://carrier.example.test/m/' || i.number || '/' || c,
            'title','Накладная перевозчика № ' || i.number)),
          CASE (i.number+c)%4 WHEN 1 THEN 'link' WHEN 2 THEN 'page' ELSE 'design' END,'inline',false
        FROM issues i JOIN projects p ON p.id=i.project_id AND p.key IN ('WIN','SML')
        CROSS JOIN generate_series(1,3) c WHERE i.number%4<>0 AND (c=1 OR i.number%10=0)`);
    } finally {
      client.release(true);
    }
    await pool.query('UPDATE core_backfills SET completed_at=NULL,last_id=NULL WHERE name=$1', [job]);
  },
};

const keys = Array.from({length: 20}, (_, index) => 'WIN-' + (199_810 + index * 10)).join(', ');
const searches = [
  {q: `key IN (${keys}) AND externalLinkCount = 1 ORDER BY externalLinkCount`},
  {q: `key IN (${keys}) ORDER BY externalLinkCount DESC`},
  {q: `key IN (${keys}) AND linkedPageCount >= 1 ORDER BY linkedPageCount DESC`},
  {q: `key IN (${keys}) ORDER BY design[totalCount]`},
  {q: 'issue = WIN-199810 AND (linkedPageCount = 0 OR design[totalCount] > 1) ORDER BY linkedPageCount'},
  {q: 'project = SML AND externalLinkCount >= 1', maxProbes: 300},
  {q: 'project = SML ORDER BY externalLinkCount DESC', maxProbes: 300},
  {q: 'project = WIN AND created >= -1d AND externalLinkCount >= 1', maxProbes: 2300},
  // A computed order can visit the whole project.
  {q: 'project = WIN AND externalLinkCount = 1 ORDER BY externalLinkCount', wholeProject: true, countReads: true},
  {q: 'project = WIN ORDER BY externalLinkCount DESC', wholeProject: true},
  {q: 'project = WIN AND NOT (linkedPageCount = 1) ORDER BY design[totalCount]', wholeProject: true, countReads: true},
  {q: 'project = WIN AND created >= -180d AND externalLinkCount >= 1', wholeProject: true, countReads: true},
];

test('during links.remote_counts selective searches probe by key and wide searches read pending counts once', async t => {
  const f = await issueFixture(t, async () => {
    const app = await createApp();
    // The fill stays pending for the whole test.
    await app.get(Backfills).onModuleDestroy();
    return app;
  }, dataset);
  const {pool} = f.db;
  const {rows: [progress]} = await pool.query<{completed_at: Date | null}>(
    'SELECT completed_at FROM core_backfills WHERE name=$1', [job]);
  assert.equal(progress?.completed_at, null);
  // Cold template creation may have observed completion before the dataset reopens the job.
  forgetCompletedBackfills(f.readiness, [job]);
  assert.equal(backfillReady(job), false);
  const capture = captureStatements(t);
  await pool.query("INSERT INTO project_members SELECT id,$1,'member' FROM projects WHERE key IN ('WIN','SML')", [f.member.id]);
  const failures: string[] = [];
  for (const mode of ['stale', 'fresh'] as const) {
    await analyzePerfTables(pool, mode, tables);
    for (const {q, wholeProject, maxProbes, countReads} of searches) {
      const request = (endpoint: 'search' | 'count') => f.request(f.member, '/query/' + endpoint + '?' + new URLSearchParams({q}));
      const plan = await planOf(pool, capture, request, true);
      const work = pendingWork(plan);
      t.diagnostic(`WINDOW ${mode} ${q.replace(keys, '<20 keys>')} ${JSON.stringify(work)}`);
      const problems = planProblems(plan, {untouched: ['issue_remote_links'],
        keyed: wholeProject ? [] : ['links_pending_counts'],
        index: wholeProject ? undefined : 'links_pending_counts_pkey',
        selective: !wholeProject, wholeProject: Boolean(wholeProject), sortedRows: maxProbes,
        maxProbes: wholeProject ? undefined : maxProbes ?? 20});
      for (const [statement, {probes, pendingBlocks, candidateBlocks}] of work.entries()) {
        const label = statement === 0 ? 'page' : 'count';
        const expectedScans = statement === 0 || countReads ? 1 : 0;
        if (wholeProject && (probes !== expectedScans || pendingBlocks > 2048))
          problems.push(`${label} reads pending counts in ${probes} scans and ${pendingBlocks} buffers`);
        if (plan.candidateProbes[statement]!.length > 1 || candidateBlocks > 5000)
          problems.push(`${label} spends ${candidateBlocks} buffers choosing how to read pending counts`);
      }
      for (const problem of problems)
        failures.push(`${mode} ${q.replace(keys, '<20 keys>')}: ${problem}`);
    }
  }
  assert.deepEqual(failures, []);
  const counted = await response<{count: number}>(await f.request(f.member,
    '/query/search?' + new URLSearchParams({q: `key IN (${keys}) AND externalLinkCount = 3`})), 200);
  // Of the twenty multiples of 10, those that are not multiples of 4 carry three uncounted links.
  assert.equal(counted.count, 10);
  const project = await response<{count: number}>(await f.request(f.member,
    '/query/count?' + new URLSearchParams({q: 'project = SML AND externalLinkCount >= 1'})), 200);
  assert.equal(project.count, 225);
  const broad = new URLSearchParams({q: 'project = WIN AND externalLinkCount = 1 ORDER BY externalLinkCount'});
  const broadPage = await response<{count: number; items: {key: string}[]}>(await f.request(f.member, '/query/search?' + broad), 200);
  assert.equal(broadPage.count, 140_000);
  assert.ok(broadPage.items.length > 0 && broadPage.items.every(({key}) => key.startsWith('WIN-')));
  const broadCount = await response<{count: number}>(await f.request(f.member, '/query/count?' + broad), 200);
  assert.equal(broadCount.count, broadPage.count);
  assert.equal(backfillReady(job), false);
});
