import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Page, ScheduleEntry} from '@taskcup/shared';
import {Pool} from 'pg';
import {sessionCookie, tokenHash} from '../src/core';
import {seedPerfIssues} from '../src/seed-perf';
import {createTestServer, type TestDataset} from './harness';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const projectKey = 'CALPERF';
const dataset: TestDataset = {
  name: 'calendar200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    const seed = new Pool({...pool.options, options: '-c transaction_timeout=15min -c statement_timeout=15min'});
    try {
      await disablePerfAutoAnalyze(seed, ['issues']);
      await seedPerfIssues(seed, projectKey, issueCount, {analyze: false});
    } finally {
      await seed.end();
    }
  },
};
const sampleCount = 30;
async function p95(sample: () => Promise<void>) {
  const times: number[] = [];
  for (let i = -5; i < sampleCount; i++) {
    const start = performance.now();
    await sample();
    if (i >= 0) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.ceil(times.length * .95) - 1]!;
}

for (const mode of perfStatsModes()) test('project calendar pages on 200,000 issues (' + mode + ')', async t => {
  for (let run = 1; run <= 3; run++) await t.test('run ' + run, async () => {
    const {db, base, close} = await createTestServer(undefined, dataset);
    try {
      await analyzePerfTables(db.pool, mode, ['issues']);
      const project = await perfProject(db.pool, projectKey);
      const token = randomBytes(32).toString('hex');
      await db.pool.query(
        "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [project.ownerId, tokenHash(token)]);
      const {rows: [range]} = await db.pool.query<{from: string; to: string; narrow: string}>(
        `SELECT (current_date-40)::text AS "from",(current_date+80)::text AS "to",
          (current_date+1)::text AS "narrow"`);
      const {rows: [volume]} = await db.pool.query<{count: number; scheduled: number}>(
        `SELECT count(*)::int AS count,count(*) FILTER (WHERE due_date BETWEEN $2 AND $3)::int AS scheduled
           FROM issues WHERE project_id=$1`, [project.id, range!.from, range!.to]);
      assert.equal(volume!.count, issueCount);
      assert.ok(volume!.scheduled >= 50_000);
      const route = base + '/projects/' + project.id + '/views/calendar';
      const request = async (suffix: string) => {
        const res = await fetch(route + suffix, {headers: {cookie: sessionCookie + '=' + token}});
        assert.equal(res.status, 200);
        const page = await res.json() as Page<ScheduleEntry>;
        assert.equal(page.items.length, 50);
        assert.ok(page.nextCursor);
      };
      const spans = [
        ['broad', '?limit=50&from=' + range!.from + '&to=' + range!.to],
        ['single day', '?limit=50&from=' + range!.narrow + '&to=' + range!.narrow],
        ['unscheduled', '/unscheduled?limit=50'],
      ];
      for (const [name, suffix] of spans) {
        const time = await p95(() => request(suffix!));
        console.log('calendar ' + mode + ' run ' + run + ' ' + name + ' p95 ' + time.toFixed(1) + 'ms');
        assert.ok(time < 300, name + ' calendar page exceeds 300 ms: ' + time.toFixed(1));
      }
    } finally {
      await close();
    }
  });
});
