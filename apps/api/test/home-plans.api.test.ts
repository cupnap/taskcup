import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {GoalHomeFeedItem, Page} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {homeFeedTables, seedHomeFeed} from './home-feed-fixture';
import {
  assertNoLargeSeqScan, captureApprovalPlanQueries, explainPlan, planBuffers, planNodes,
} from './business-plan-assertions';
import {analyzePerfTables} from './perf-stats';

const histories = ['goal_status_updates', 'goal_home_project_updates'];
const feedIndexes = ['goal_project_updates_feed', 'goal_status_updates_feed', 'goal_home_project_updates_feed'];
const pageSize = 50;

test('Home feed seeks across one million updates before and after ANALYZE', {timeout: 600_000}, async t => {
  const f = await issueFixture(t);
  const {expected, grantedHomeId, visibleStreams} = await seedHomeFeed(f);
  for (const mode of ['stale', 'fresh'] as const) {
    await analyzePerfTables(f.db.pool, mode, homeFeedTables);
    await t.test(mode, async subtest => {
      let cursor: string | null = null;
      for (let page = 0; page < 2; page++) {
        const path: string = '/goals/home' + (cursor ? '?' + new URLSearchParams({cursor}) : '');
        const {result, queries} = await captureApprovalPlanQueries(async () =>
          response<Page<GoalHomeFeedItem>>(await f.request(f.viewer, path), 200));
        assert.deepEqual(result.items.map(item => ({id: item.id, homeProject: item.homeProject === true})),
          expected.slice(page * pageSize, (page + 1) * pageSize));
        if (page === 0) assert.equal(result.items[0]?.projectId, grantedHomeId);
        assert.ok(new Set(result.items.map(item => item.authorName)).size > 1, 'page contains multiple authors');
        assert.ok(result.nextCursor);
        cursor = result.nextCursor;

        const feeds = queries.filter(({text}) => /^\s*(SELECT|WITH)\b/i.test(text) &&
          histories.some(table => new RegExp(`\\b${table}\\b`).test(text)));
        assert.equal(feeds.length, 1, 'one statement reads the feed page');
        const people = queries.filter(({text}) => /^\s*SELECT\b.*\bFROM users\b/is.test(text));
        assert.ok(people.length <= 1, 'one batched author lookup per page');
        const plan = await explainPlan(f.db.pool, queries, feeds[0]!);
        assertNoLargeSeqScan(plan, histories);
        const nodes = planNodes(plan);
        const streamScans = nodes.filter(node => feedIndexes.includes(node['Index Name'] ?? '') && node['Actual Loops']);
        for (const name of feedIndexes)
          assert.ok(streamScans.some(node => node['Index Name'] === name), `missing ordered seek via ${name}`);
        if (page > 0) assert.ok(streamScans.every(node => node['Index Cond']?.includes('ROW(created_at, id) <')),
          'seek to the cursor inside each stream index');

        const historyRows = nodes.filter(node => histories.includes(node['Relation Name'] ?? '')).reduce((total, node) =>
          total + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) +
            (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 0), 0);
        const buffers = planBuffers(plan);
        subtest.diagnostic(`page ${page + 1}: ${historyRows} update rows, ${buffers} shared buffers`);
        assert.ok(historyRows <= visibleStreams + 4 * (pageSize + 1), 'read stream heads and a bounded page of updates');
        assert.ok(buffers <= 8 * visibleStreams + 20 * pageSize, 'buffers scale with subscriptions and page size');
        for (const node of nodes.filter(node => node['Node Type'].endsWith('Sort'))) {
          assert.ok((node.Plans ?? []).every(input => (input['Actual Rows'] ?? 0) <= visibleStreams),
            'sort stream heads or the selected page of updates');
        }
      }
    });
  }
});
