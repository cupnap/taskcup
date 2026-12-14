import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Board, BoardIssue, Issue, IssueSummary, Page, QueryIssue} from '@taskcup/shared';
import {sessionCookie, tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {worklogPerfDataset, worklogPerfKey, worklogPerfTables} from './fixtures/worklog-perf';
import {perfProject} from './perf-datasets';
import {analyzePerfTables, perfStatsModes} from './perf-stats';

async function p95(run: (index: number) => Promise<void>) {
  const warmup = 6, count = 40;
  const samples: number[] = [];
  for (let i = 0; i < count + warmup; i++) {
    const start = performance.now();
    await run(i);
    if (i >= warmup) samples.push(performance.now() - start);
  }
  return samples.sort((a, b) => a - b)[Math.ceil(samples.length * .95) - 1]!;
}

for (const mode of perfStatsModes()) test('200,000 issues with estimates and worklogs meet API budgets (' + mode + ')', async t => {
  for (let cycle = 1; cycle <= 3; cycle++) {
    await t.test('run ' + cycle, async sub => {
      const {db, base: address, close} = await createTestServer(undefined, worklogPerfDataset);
      try {
        const project = await perfProject(db.pool, worklogPerfKey);
        await analyzePerfTables(db.pool, mode, worklogPerfTables);
        const token = randomBytes(32).toString('hex');
        await db.pool.query(
          "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
          [project.ownerId, tokenHash(token)],
        );
        const headers = {
          cookie: sessionCookie + '=' + token, origin: 'http://taskcup.test',
          'x-taskcup-request': '1', 'content-type': 'application/json',
        };
        const get = async <T>(path: string) => {
          const res = await fetch(address + path, {headers});
          const body = await res.json();
          assert.equal(res.status, 200, JSON.stringify(body));
          return body as T;
        };
        const board = await fetch(address + '/projects/' + project.id + '/boards', {
          method: 'POST', headers, body: JSON.stringify({kind: 'kanban', name: 'Окна загрузки склада'}),
        });
        assert.equal(board.status, 201);
        const {id, columns} = await board.json() as Board;
        const column = columns.find(value => !value.backlog && value.statusIds.length === 1)!;
        const list = await p95(async () => {
          const page = await get<Page<IssueSummary>>('/projects/' + project.id + '/issues?limit=50');
          assert.equal(page.items.length, 50);
          assert.ok(page.items.some(row => row.extensions?.originalEstimate !== undefined));
        });
        const card = await p95(async index => {
          const issue = await get<Issue>('/issues/WTIME-' + (15 * (1 + index * 263)));
          assert.ok(Number(issue.extensions?.timeSpent) > 0);
        });
        const cards = await p95(async () => {
          const page = await get<Page<BoardIssue>>('/boards/' + id + '/cards?limit=50&columnId=' + column.id);
          assert.equal(page.items.length, 50);
          assert.ok(page.items.some(row => row.timeTracking));
        });
        const estimate = await p95(async () => {
          const q = 'project = WTIME AND originalEstimate >= 2d ORDER BY remainingEstimate DESC';
          const page = await get<Page<QueryIssue>>('/query/search?' + new URLSearchParams({q, columns: 'originalEstimate,timeSpent'}));
          assert.ok(page.items.length);
        });
        const logSearch = await p95(async () => {
          const q = 'project = WTIME AND worklogDate >= "2026-05-30" AND worklogComment ~ "термодатчик" ORDER BY timeSpent DESC';
          const page = await get<Page<QueryIssue>>('/query/search?' + new URLSearchParams({q}));
          assert.ok(page.items.length);
        });
        sub.diagnostic(`p95 ms, 40 requests after 6 warmups: list ${list.toFixed(2)}, card ${card.toFixed(2)}, board ${cards.toFixed(2)}, estimate TQL ${estimate.toFixed(2)}, worklog TQL ${logSearch.toFixed(2)}`);
        assert.ok(card < 100, 'Card p95 < 100 ms');
        assert.ok(list < 300 && cards < 300 && estimate < 300 && logSearch < 300, 'List, board and TQL p95 < 300 ms');
      } finally {
        await close();
      }
    });
  }
});
