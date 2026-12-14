import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {AgentProfile, AgentSession, AgentSessionSummary, Page} from '@taskcup/shared';
import {queueCredential} from '../src/core/queued-actor';
import {insertApiToken} from '../src/modules/tokens';
import {issueFixture, response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues', 'query_document_issue_rows', 'ai_agent_sessions', 'ai_agent_profiles', 'projects', 'project_members'];
const path = '/ai/agent-sessions';
const p95 = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;

for (const mode of perfStatsModes()) test('agent session lists on 200k issues and 9k restricted sessions (' + mode + ')', async t => {
  const f = await issueFixture(t, undefined, perfIssues('FLEET', 200_000));
  const project = await perfProject(f.db.pool, 'FLEET');
  const base = '/projects/' + project.id + '/agents';
  await disablePerfAutoAnalyze(f.db.pool, tables);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin'),($1,$3,'member')", [project.id, f.admin.id, f.member.id]);
  const agent = await response<AgentProfile>(await f.request(f.admin, base, 'POST', {
    name: 'Проверка поставок', description: '', instructions: 'Уточни подтверждения поставки.', enabled: true,
  }), 201);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project.id, agent.accountId]);
  const {rows: [inbox]} = await f.db.pool.query<{id: string}>('SELECT id FROM issues WHERE project_id=$1 AND number=10001', [project.id]);
  const sample = await response<AgentSession>(await f.request(f.member, base + '/' + agent.id + '/sessions', 'POST', {
    issueId: inbox!.id, prompt: 'Проверь ближайшую поставку с учётом выходных.',
  }), 201);
  const {rows: [credential]} = await f.db.pool.query<{id: string}>('SELECT id FROM sessions WHERE user_id=$1', [f.member.id]);
  const {rows: [level]} = await f.db.pool.query<{id: string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Закрытая проверка поставок',ARRAY['role:admin']) RETURNING id`, [project.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE project_id=$1 AND number BETWEEN 1001 AND 10000', [project.id, level!.id]);
  await f.db.pool.query(`INSERT INTO ai_agent_sessions(agent_id,issue_id,owner_id,owner_credential,agent_version,updated_at)
    SELECT $2,id,$3,$4,1,statement_timestamp() + number * interval '1 millisecond'
    FROM issues WHERE project_id=$1 AND number BETWEEN 1 AND 10000`,
  [project.id, agent.id, f.member.id, queueCredential({id: f.member.id, sysadmin: false, sessionId: credential!.id})]);
  await analyzePerfTables(f.db.pool, mode, tables);
  assert.equal((await f.db.pool.query('SELECT count(*)::int AS n FROM issues WHERE project_id=$1', [project.id])).rows[0].n, 200000);
  for (let run = 1; run <= 3; run++) {
    const bearer = 'trk_' + randomBytes(32).toString('base64url');
    await f.db.transaction(({client}) => insertApiToken(client, agent.accountId, 'Perf ' + run, ['write'], 1, bearer));
    const personal: number[] = [], assignments: number[] = [], detail: number[] = [];
    for (let i = 0; i < 23; i++) {
      const start = performance.now();
      const mine = await response<Page<AgentSessionSummary>>(await f.request(f.member, path), 200);
      const mineDone = performance.now();
      const assigned = await response<Page<AgentSessionSummary>>(await fetch(f.base + path + '/assigned', {
        headers: {authorization: 'Bearer ' + bearer},
      }), 200);
      const assignedDone = performance.now();
      const item = await response<AgentSession>(await f.request(f.member, path + '/' + sample.id), 200);
      assert.deepEqual(mine.items.map(row => row.id), assigned.items.map(row => row.id));
      assert.equal(mine.items.length, 50);
      assert.ok(mine.nextCursor);
      assert.ok(mine.items.every(row => Number(row.issueKey.split('-')[1]) <= 1000));
      assert.equal(item.id, sample.id);
      if (i >= 3) {
        personal.push(mineDone - start);
        assignments.push(assignedDone - mineDone);
        detail.push(performance.now() - assignedDone);
      }
    }
    t.diagnostic(`${mode} run ${run} personal ${p95(personal).toFixed(2)} ms, assignments ${p95(assignments).toFixed(2)} ms, detail ${p95(detail).toFixed(2)} ms`);
    assert.ok(p95(personal) < 300);
    assert.ok(p95(assignments) < 300);
    assert.ok(p95(detail) < 100);
  }
});
