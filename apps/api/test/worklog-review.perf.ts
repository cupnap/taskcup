import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Board, Page, QueryIssue} from '@taskcup/shared';
import {sessionCookie, tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {worklogPerfDataset, worklogPerfKey, worklogPerfTables} from './fixtures/worklog-perf';
import {perfProject} from './perf-datasets';
import {analyzePerfTables, perfStatsModes} from './perf-stats';

const reviewerQueries = [
  'timeSpent > 1h ORDER BY timeSpent DESC',
  'ORDER BY timeSpent DESC',
  'NOT remainingEstimate > 2h',
  'remainingEstimate != 1h ORDER BY originalEstimate',
  'aggregateTimeSpent > 0',
  'workRatio > 50',
  'worklogAuthor = currentUser()',
  'worklogDate >= "2026-04-01" ORDER BY worklogDate DESC',
  'NOT worklogDate = "2026-04-01"',
];
const rangeFields = {
  originalEstimate: '1h', timeOriginalEstimate: '1h', remainingEstimate: '1h', timeEstimate: '1h', timeSpent: '1h',
  aggregateOriginalEstimate: '1h', aggregateRemainingEstimate: '1h', aggregateTimeSpent: '1h', workRatio: '50',
  worklogDate: '"2026-04-01"',
};
const fieldChecks = [
  ...Object.entries(rangeFields).map(([field, value]) => `(${field} IS EMPTY OR NOT ${field} < ${value}) ORDER BY ${field} DESC`),
  '(worklogAuthor IS EMPTY OR NOT worklogAuthor = currentUser()) ORDER BY worklogAuthor',
  'NOT worklogComment ~ "термодатчик" ORDER BY worklogComment',
];

async function p95(run: () => Promise<void>) {
  const samples: number[] = [];
  const warmup = 3, sampleCount = 20;
  for (let i = 0; i < warmup + sampleCount; i++) {
    const start = performance.now();
    await run();
    if (i >= warmup) samples.push(performance.now() - start);
  }
  return samples.sort((a, b) => a - b)[Math.ceil(samples.length * .95) - 1]!;
}

function queryPath(q: string, wide = false) {
  return '/query/search?' + new URLSearchParams({
    q: 'project = ' + worklogPerfKey + (q.startsWith('ORDER BY') ? ' ' : ' AND ') + q,
    columns: wide
      ? 'originalEstimate,remainingEstimate,timeSpent,aggregateOriginalEstimate,aggregateRemainingEstimate,aggregateTimeSpent,workRatio,worklogDate,worklogAuthor,worklogComment'
      : 'timeSpent,aggregateTimeSpent,workRatio',
  });
}

for (const mode of perfStatsModes()) for (const suite of ['search', 'reports'] as const)
  test('worklog ' + suite + ' review p95 (' + mode + ')', async t => {
    for (let cycle = 1; cycle <= 3; cycle++) {
      await t.test('run ' + cycle, async sub => {
        const {db, base: address, close} = await createTestServer(undefined, worklogPerfDataset);
        try {
          const project = await perfProject(db.pool, worklogPerfKey);
          await analyzePerfTables(db.pool, mode, worklogPerfTables);
          const token = randomBytes(32).toString('hex');
          await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [project.ownerId, tokenHash(token)]);
          const headers = {cookie: sessionCookie + '=' + token, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'};
          const get = async (path: string) => {
            const res = await fetch(address + path, {headers});
            const body = await res.text();
            assert.equal(res.status, 200, body.slice(0, 240));
            return JSON.parse(body) as Page<QueryIssue> & {count?: number};
          };
          const failures: string[] = [];
          const measure = async (label: string, run: () => Promise<void>) => {
            try {
              const ms = await p95(run);
              sub.diagnostic(`${ms.toFixed(1)}ms ${label}`);
              if (ms >= 300) failures.push(`${label} ${ms.toFixed(1)}ms ≥ 300ms`);
            } catch (error) {
              failures.push(label + ' ' + String(error));
            }
          };
          if (suite === 'reports') {
            const board = await fetch(address + '/projects/' + project.id + '/boards', {
              method: 'POST', headers, body: JSON.stringify({kind: 'kanban', name: 'Доска учёта времени'}),
            });
            assert.equal(board.status, 201);
            const {id} = await board.json() as Board;
            const {rows: [version]} = await db.pool.query<{id: string}>('SELECT id FROM release_versions WHERE project_id=$1', [project.id]);
            const reports = '/boards/' + id + '/reports?kind=';
            for (const [label, path] of [
              ['time tracking report', reports + 'timeTracking'],
              ['least complete report', reports + 'timeTracking&sort=leastComplete'],
              ['user workload report', reports + 'userWorkload&userId=' + project.ownerId],
              ['version workload report', reports + 'versionWorkload&versionId=' + version!.id],
            ] as const) await measure(label, async () => { await get(path); });
          } else {
            for (const q of reviewerQueries) await measure(q, async () => { await get(queryPath(q)); });
            for (const q of fieldChecks) await measure('wide ' + q, async () => {
              const page = await get(queryPath(q, true));
              assert.ok((page.count ?? 0) >= 50_000, 'the predicate must match at least 50,000 issues');
            });
            for (const [label, path] of [
              ['timesheet', '/worklog/timesheet?week=2026-04-13'],
              ['project timesheet', '/worklog/timesheet?week=2026-04-13&projectId=' + project.id],
            ] as const) await measure(label, async () => { await get(path); });
          }
          assert.deepEqual(failures, []);
        } finally {
          await close();
        }
      });
    }
  });
