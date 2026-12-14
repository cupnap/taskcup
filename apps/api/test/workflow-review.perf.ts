import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import type {IssueStatus, WorkflowScheme} from '@taskcup/shared';
import {sessionCookie, tokenHash} from '../src/core';
import {createTestServer, type TestDataset} from './harness';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, perfStatsModes} from './perf-stats';

const baseDataset = perfIssues('RULES', 200_000);
const dataset: TestDataset = {
  ...baseDataset,
  sources: [...baseDataset.sources, __filename],
  async build(pool) {
    // The bulk-seed transaction can take over a minute on a shared runner.
    const seedConnection = new Pool({...pool.options, options: '-c transaction_timeout=180000'});
    try {
      await baseDataset.build(seedConnection);
    } finally {
      await seedConnection.end();
    }
  },
};

function p95(samples: number[]) {
  return [...samples].sort((a, b) => a - b)[Math.floor(samples.length * 0.95) - 1]!;
}

for (const mode of perfStatsModes()) test('review: rule-heavy transitions on 200,000 issues (' + mode + ')', async t => {
  for (let run = 1; run <= 3; run++) await t.test('sample ' + run, async () => {
    const {db, base, close} = await createTestServer(undefined, dataset);
    try {
      const project = await perfProject(db.pool, 'RULES');
      const {rows: [state]} = await db.pool.query<{live: WorkflowScheme}>(
        'SELECT live FROM workflow_schemes WHERE project_id=$1', [project.id],
      );
      const statuses = state!.live.statuses;
      for (const status of statuses) status.properties = {permissions: [{action: 'issue.edit', allow: [{kind: 'role', id: 'admin'}, {kind: 'lead'}]}]};
      for (const edge of state!.live.workflows[0]!.transitions) {
        edge.conditionMode = 'any';
        edge.conditions = [
          {kind: 'previous-status', statusId: edge.to, mostRecent: true},
          {kind: 'previous-status', statusId: edge.to},
          {kind: 'subtasks-in-status', statusIds: [edge.to]},
        ];
        edge.validators = [{kind: 'children-done'}, {kind: 'regex', field: 'title', pattern: '^.+$'}];
        edge.postFunctions = [{kind: 'set-field', field: 'labels', value: ['perf']}, {kind: 'event', name: 'perf.done'}];
      }
      await db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [project.id, state!.live]);
      await analyzePerfTables(db.pool, mode, ['issues', 'query_documents', 'query_document_issue_rows']);
      const token = randomBytes(32).toString('hex');
      await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [project.ownerId, tokenHash(token)]);
      const headers = {cookie: sessionCookie + '=' + token, 'x-taskcup-background': '1', 'content-type': 'application/json', origin: 'http://taskcup.test', 'x-taskcup-request': '1'};
      const keys = Array.from({length: 110}, (_, index) => 'RULES-' + (index * 1789 + 7));
      const {rows} = await db.pool.query<{key: string; status_id: string}>(
        `SELECT p.key||'-'||i.number AS key,i.status_id FROM issues i JOIN projects p ON p.id=i.project_id
         WHERE p.key='RULES' AND (p.key||'-'||i.number)=ANY($1::text[])`, [keys]);
      const current = new Map(rows.map(row => [row.key, row.status_id]));
      const list: number[] = [];
      const write: number[] = [];
      for (const [index, key] of keys.entries()) {
        let start = performance.now();
        const choices = await fetch(base + '/issues/' + key + '/transitions', {headers});
        const available = await choices.json() as IssueStatus[];
        assert.equal(choices.status, 200, JSON.stringify(available));
        if (index >= 10) list.push(performance.now() - start);
        const target = available.find(status => status.id !== current.get(key)) ?? statuses.find(status => status.id !== current.get(key))!;
        start = performance.now();
        const result = await fetch(base + '/issues/' + key, {method: 'PATCH', headers, body: JSON.stringify({statusId: target.id})});
        const text = await result.text();
        assert.equal(result.status, 200, text);
        if (index >= 10) write.push(performance.now() - start);
      }
      const listMs = p95(list);
      const writeMs = p95(write);
      t.diagnostic(`sample ${run}, p95 ms (${mode}) transitions-list ${listMs.toFixed(2)}, transition-write ${writeMs.toFixed(2)}`);
      assert.ok(listMs < 100, 'Transition choices exceeded their 100 ms budget');
      assert.ok(writeMs < 300, 'Transition writes exceeded their 300 ms budget');
    } finally {
      await close();
    }
  });
});
