import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze} from './perf-stats';
import {planOf, planProblems} from './links-plan';
import {captureStatements} from './query-plan-inspection';

// Link counts of 200,000 issues: three quarters have one link of mixed kinds, every tenth has three.
// Searches by link counts read only issue columns, and a selective count filter is served by its index.
const issueCount = 200_000;
const tables = ['issues', 'issue_remote_links'];

const dataset: TestDataset = {
  name: 'linksplan' + issueCount,
  sources: [__filename, ...perfSources],
  async build(pool: Pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await seedPerfIssues(pool, 'PLAN', issueCount, {analyze: false});
    const client = await pool.connect();
    try {
      await client.query("SET transaction_timeout='15min'");
      await client.query("SET statement_timeout='15min'");
      await client.query('BEGIN');
      await client.query('ALTER TABLE issue_remote_links DISABLE TRIGGER links_issue_counts');
      await client.query(`INSERT INTO issue_remote_links(issue_id,global_id,data,kind,display)
        SELECT i.id,'carrier::' || i.number || '::' || c,
          jsonb_build_object('object',jsonb_build_object('url','https://carrier.example.test/m/' || i.number || '/' || c,
            'title','Накладная перевозчика № ' || i.number)),
          CASE (i.number+c)%4 WHEN 1 THEN 'link' WHEN 2 THEN 'page' ELSE 'design' END,'inline'
        FROM issues i JOIN projects p ON p.id=i.project_id AND p.key='PLAN'
        CROSS JOIN generate_series(1,3) c WHERE i.number%4<>0 AND (c=1 OR i.number%10=0)`);
      // Seed-only shortcut: the counts are what the trigger would store; issue triggers stay out of the bulk update.
      await client.query('ALTER TABLE issues DISABLE TRIGGER USER');
      await client.query(`UPDATE issues i SET external_link_count=l.total,linked_page_count=l.pages,linked_design_count=l.designs
        FROM (SELECT issue_id,count(*)::int AS total,(count(*) FILTER (WHERE kind='page'))::int AS pages,
          (count(*) FILTER (WHERE kind='design'))::int AS designs FROM issue_remote_links GROUP BY issue_id) l
        WHERE l.issue_id=i.id`);
      await client.query('ALTER TABLE issues ENABLE TRIGGER USER');
      await client.query('ALTER TABLE issue_remote_links ENABLE TRIGGER links_issue_counts');
      await client.query('COMMIT');
    } finally {
      client.release(true);
    }
  },
};

// The link fields read issue columns. A selective filter can use their
// indexes, which also serve ordered pages without sorting every match.
const searches = [
  {q: 'project = PLAN AND externalLinkCount >= 3', index: 'links_external_count_order', selective: true},
  {q: 'project = PLAN AND design[totalCount] >= 2 ORDER BY design[totalCount] DESC', orderedIndex: 'links_design_count_order', selective: true},
  {q: 'project = PLAN AND linkedPageCount = 1 ORDER BY linkedPageCount'},
  {q: 'project = PLAN AND NOT (linkedPageCount = 1) ORDER BY linkedPageCount', orderedIndex: 'links_page_count_order'},
  {q: 'project = PLAN ORDER BY externalLinkCount DESC', orderedIndex: 'links_external_count_order'},
];

test('link count searches on 200,000 issues read only issue columns and serve ordered pages from their indexes', async t => {
  const f = await issueFixture(t, undefined, dataset);
  const {pool} = f.db;
  const capture = captureStatements(t);
  await pool.query("INSERT INTO project_members SELECT id,$1,'member' FROM projects WHERE key='PLAN'", [f.member.id]);
  const failures: string[] = [];
  for (const mode of ['stale', 'fresh'] as const) {
    await analyzePerfTables(pool, mode, tables);
    for (const {q, index, orderedIndex, selective} of searches) {
      const plan = await planOf(pool, capture,
        endpoint => f.request(f.member, '/query/' + endpoint + '?' + new URLSearchParams({q})));
      // With no column statistics PostgreSQL may prefer the project index to the count index.
      for (const problem of planProblems(plan, {index: mode === 'fresh' ? index : undefined, orderedIndex, selective,
        untouched: ['issue_remote_links', 'links_pending_counts']}))
        failures.push(`${mode} ${q}: ${problem}`);
    }
  }
  assert.deepEqual(failures, []);
});
