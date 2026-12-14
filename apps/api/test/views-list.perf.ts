import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import test from 'node:test';
import type {IssueListItem, Page} from '@taskcup/shared';
import {Pool} from 'pg';
import {sessionCookie, tokenHash} from '../src/core';
import {seedPerfIssues} from '../src/seed-perf';
import {createTestServer, type TestDataset} from './harness';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const count = 200_000;
const dataset: TestDataset = {
  name: 'list' + count,
  sources: [...perfSources, __filename],
  async build(pool) {
    const seed = new Pool({...pool.options, options:'-c transaction_timeout=15min -c statement_timeout=15min'});
    try {
      await disablePerfAutoAnalyze(seed, ['issues']);
      const {id} = await seedPerfIssues(seed, 'LVIEW', count, {analyze:false});
      await seed.query(`UPDATE issues SET type_id=(SELECT id FROM issue_types WHERE project_id=$1 AND epic LIMIT 1)
        WHERE project_id=$1 AND number IN (1,190001)`, [id]);
      await seed.query(`UPDATE issues child SET parent_id=parent.id FROM issues parent
        WHERE child.project_id=$1 AND parent.project_id=$1
          AND ((parent.number=1 AND child.number BETWEEN 2 AND 501)
            OR (parent.number=190001 AND child.number BETWEEN 190002 AND 195000))`, [id]);
    } finally {
      await seed.end();
    }
  },
};

const warmups = 5;
const samples = 40;
async function sample(read: (index: number) => Promise<void>) {
  const times: number[] = [];
  for (let index = 0; index < samples + warmups; index++) {
    const start = performance.now();
    await read(index);
    if (index >= warmups) times.push(performance.now() - start);
  }
  return times.sort((a,b) => a-b)[Math.ceil(samples * 0.95)-1]!;
}

for (const mode of perfStatsModes()) test('list rank, hierarchy, epic groups and TQL on 200,000 issues (' + mode + ' statistics)', async t => {
  for (let run = 1; run <= 3; run++) await t.test('run ' + run, async t => {
    const server = await createTestServer(undefined, dataset);
    t.after(() => server.close());
    const {db, base} = server;
    const project = await perfProject(db.pool, 'LVIEW');
    await analyzePerfTables(db.pool, mode, ['issues']);
    const token = randomBytes(32).toString('hex');
    await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [project.ownerId, tokenHash(token)]);
    const headers = {cookie: sessionCookie + '=' + token};
    const {rows: [root]} = await db.pool.query<{id: string}>(
      'SELECT id FROM issues WHERE project_id=$1 AND number=1', [project.id]);
    const roots = '/projects/' + project.id + '/issues?sort=rank&direction=asc&hierarchy=roots&groupBy=epic&limit=50&extensionFields=rank';
    const paths = {
      full: '/projects/' + project.id + '/issues?limit=50',
      normal: '/projects/' + project.id + '/issues?limit=50&extensionFields=',
      rank: '/projects/' + project.id + '/issues?sort=rank&direction=asc&limit=50&extensionFields=rank',
      roots,
      refreshedRoot: roots + '&ids=' + root!.id,
      groups: '/projects/' + project.id + '/issues?sort=rank&direction=asc&groupBy=epic&limit=50&extensionFields=rank',
      tql: '/query/search?' + new URLSearchParams({q:'project=LVIEW AND issueNumber NOT IN (1) ORDER BY rank ASC', limit:'50'}),
    };
    const misses: string[] = [];
    for (const [name, path] of Object.entries(paths)) {
      const p95 = await sample(async () => {
        const response = await fetch(base + path, {headers});
        assert.equal(response.status, 200);
        const {items, nextCursor} = await response.json() as Page<IssueListItem>;
        if (name === 'refreshedRoot') {
          assert.deepEqual(items.map(({id, hasChildren}) => ({id, hasChildren})), [{id: root!.id, hasChildren: true}]);
          assert.equal(nextCursor, null);
          return;
        }
        assert.equal(items.length, 50);
        assert.ok(nextCursor);
        if (name === 'roots') {
          assert.equal(items[0]?.number, 1);
          assert.equal(items[0]?.hasChildren, true);
          assert.equal(items[1]?.number, 502);
        }
        if (name === 'groups') {
          assert.equal(items[1]?.epic?.key, 'LVIEW-1');
          assert.deepEqual(items[1]?.groupValues, [{id: root!.id, name: items[0]!.title}]);
        }
      });
      t.diagnostic(name + ' p95 ' + p95.toFixed(2) + ' ms (' + samples + ' measurements)');
      const budget = name === 'refreshedRoot' ? 100 : 300;
      if (p95 >= budget) misses.push(name + ' p95 ' + p95.toFixed(2) + ' ms must be under ' + budget + ' ms');
    }
    const card = await sample(async index => {
      const key = project.key + '-' + (1 + index * 1789);
      const response = await fetch(base + '/issues/' + key, {headers});
      assert.equal(response.status, 200);
      assert.equal((await response.json() as {key: string}).key, key);
    });
    t.diagnostic('card p95 ' + card.toFixed(2) + ' ms');
    if (card >= 100) misses.push('card p95 ' + card.toFixed(2) + ' ms must be under 100 ms');
    assert.deepEqual(misses, []);
  });
});
