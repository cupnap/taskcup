import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import type { Issue, IssueScreens, IssueSummary, Page } from '@taskcup/shared';
import { sessionCookie, tokenHash } from '../src/core';
import { createTestServer } from './harness';
import { perfIssues, perfProject } from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const warmup = 10;
const sampleCount = 100;
const issueCount = 200_000;
async function p95(run: (index: number) => Promise<void>) {
  const samples: number[] = [];
  for (let index = 0; index < warmup + sampleCount; index++) {
    const start = performance.now();
    await run(index);
    if (index >= warmup) samples.push(performance.now() - start);
  }
  samples.sort((left, right) => left - right);
  return samples[Math.ceil(samples.length * 0.95) - 1]!;
}
for (const mode of perfStatsModes('fresh')) test('200,000 issues meet HTTP p95 budgets on three independent runs' + ' (' + mode + ' statistics)', async (t) => {
  for (let run = 1; run <= 3; run++) {
    await t.test('run ' + run, async () => {
      const {db, base, close} = await createTestServer(undefined, perfIssues('PERF', issueCount));
      try {
        const tables = ['issues'];
        await disablePerfAutoAnalyze(db.pool, tables);
        const project = await perfProject(db.pool, 'PERF');
        await analyzePerfTables(db.pool, mode, tables);
        const {rows: [volume]} = await db.pool.query<{count: number}>(
          'SELECT count(*)::int AS count FROM issues WHERE project_id=$1', [project.id],
        );
        assert.equal(volume?.count, issueCount);
        const token = randomBytes(32).toString('hex');
        await db.pool.query(
          "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
          [project.ownerId, tokenHash(token)],
        );
        const headers = {cookie: sessionCookie + '=' + token};
        const route = base + '/projects/' + project.id + '/issues';
        const list = await p95(async () => {
          const res = await fetch(route + '?limit=50', {headers});
          assert.equal(res.status, 200);
          const page = (await res.json()) as Page<IssueSummary>;
          assert.equal(page.items.length, 50);
          assert.equal(page.items[0]?.number, project.lastNumber);
          assert.ok(page.nextCursor);
        });
        const card = await p95(async (index) => {
          const key = project.key + '-' + (1 + index * 1789);
          const res = await fetch(base + '/issues/' + key, {headers});
          assert.equal(res.status, 200);
          const issue = (await res.json()) as Issue;
          assert.equal(issue.key, key);
          assert.equal(typeof issue.description, 'string');
        });
        const create = await p95(async (index) => {
          const res = await fetch(route, {
            method: 'POST',
            headers: {...headers, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
            body: JSON.stringify({title: 'Проверить доставку в выходной · ' + index, labels: ['доставка']}),
          });
          assert.equal(res.status, 201);
          const issue = (await res.json()) as Issue;
          assert.equal(issue.number, project.lastNumber + index + 1);
        });
        await db.pool.query(
          `WITH screen AS (
             INSERT INTO issue_screens(name,tabs) VALUES('Поставка',
               jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'name','Общие','fields',jsonb_build_array('title','dueDate'))))
             RETURNING id
           ), operations AS (
             INSERT INTO issue_screen_schemes(name,default_screen_id) SELECT 'Операции склада',id FROM screen RETURNING id
           ), types AS (
             INSERT INTO issue_type_screen_schemes(name,default_scheme_id) SELECT 'Типы задач склада',id FROM operations RETURNING id
           )
           INSERT INTO project_screen_schemes(project_id,scheme_id,version) SELECT $1,id,1 FROM types`, [project.id],
        );
        const configuredCard = await p95(async (index) => {
          const key = project.key + '-' + (1 + index * 1789);
          const path = base + '/issues/' + key;
          const [details, layout] = await Promise.all([fetch(path, {headers}), fetch(path + '/screens', {headers})]);
          assert.equal(details.status, 200);
          assert.equal(layout.status, 200);
          assert.equal(((await details.json()) as Issue).key, key);
          assert.equal(((await layout.json()) as IssueScreens).view?.name, 'Поставка');
        });
        t.diagnostic(`run ${run}, 200,000 issues, ${sampleCount} measurements each after ${warmup} warmups: list p95 ${list.toFixed(2)} ms, card ${card.toFixed(2)} ms, create ${create.toFixed(2)} ms, card + configured screens ${configuredCard.toFixed(2)} ms`);
        assert.ok(list < 150, 'First issue page p95 must be under 150 ms');
        assert.ok(card < 100, 'Issue detail p95 must be under 100 ms');
        assert.ok(configuredCard < 100, 'Issue detail and configured screen presentation p95 must be under 100 ms');
        assert.ok(create < 100, 'Issue creation p95 must be under 100 ms');
      } finally {
        await close();
      }
    });
  }
});
