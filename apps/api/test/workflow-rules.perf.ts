import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, IssueStatus, IssueSummary, Page, WorkflowScheme} from '@taskcup/shared';
import {sessionCookie, tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const dataset = perfIssues('RULES', issueCount);

async function sampleP95(run: (index: number) => Promise<void>) {
  const samples: number[] = [];
  for (let index = 0; index < 110; index++) {
    const start = performance.now();
    await run(index);
    if (index >= 10) samples.push(performance.now() - start);
  }
  return samples.sort((left, right) => left - right)[94]!;
}

for (const mode of perfStatsModes()) test('workflow properties and conditions on 200,000 issues (' + mode + ')', async t => {
  for (let run = 1; run <= 3; run++) await t.test('sample ' + run, async () => {
    const {db, base, close} = await createTestServer(undefined, dataset);
    try {
      const project = await perfProject(db.pool, 'RULES');
      const {rows: [state]} = await db.pool.query<{live: WorkflowScheme}>(
        'SELECT live FROM workflow_schemes WHERE project_id=$1', [project.id],
      );
      for (const status of state!.live.statuses) status.properties = {editable: false};
      for (const edge of state!.live.workflows[0]!.transitions)
        edge.conditions = [{kind: 'principal', principal: {kind: 'role', id: 'admin'}}];
      await db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [project.id, state!.live]);
      await analyzePerfTables(db.pool, mode, ['issues', 'query_documents', 'query_document_issue_rows']);
      const token = randomBytes(32).toString('hex');
      await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [project.ownerId, tokenHash(token)]);
      const headers = {cookie: sessionCookie + '=' + token, 'x-taskcup-background': '1'};
      async function get<T>(path: string): Promise<T> {
        const result = await fetch(base + path, {headers});
        const value = await result.json();
        assert.equal(result.status, 200, JSON.stringify(value));
        return value as T;
      }
      const issuePath = (index: number) => '/issues/RULES-' + (index * 1789 + 1);
      const list = await sampleP95(async () => {
        const page = await get<Page<IssueSummary>>('/projects/' + project.id + '/issues?limit=50');
        assert.equal(page.items.length, 50);
      });
      const search = await sampleP95(async () => {
        const page = await get<Page<IssueSummary>>('/query/search?' + new URLSearchParams({q: 'project = RULES ORDER BY key DESC', limit: '50'}));
        assert.equal(page.items.length, 50);
      });
      const card = await sampleP95(async index => {
        const issue = await get<Issue>(issuePath(index));
        assert.ok(!issue.actions.includes('issue.edit'));
      });
      const transitions = await sampleP95(async index => {
        const available = await get<IssueStatus[]>(issuePath(index) + '/transitions');
        assert.equal(available.length, 2);
      });
      t.diagnostic(`p95 in milliseconds, list ${list.toFixed(2)}, search ${search.toFixed(2)}, card ${card.toFixed(2)}, transitions ${transitions.toFixed(2)}`);
      assert.ok(list < 300);
      assert.ok(search < 300);
      assert.ok(card < 100);
      assert.ok(transitions < 100);
    } finally {
      await close();
    }
  });
});
