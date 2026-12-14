import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {WorkflowApprovalRound, WorkflowScheme} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const key = 'SIGN';
const tables = ['issues', 'workflow_approval_rounds', 'workflow_approval_people', 'workflow_approval_search'];
const dataset: TestDataset = {
  name: 'approvals200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const project = await seedPerfIssues(pool, key, 200_000, {analyze: false});
    const {rows: [scheme]} = await pool.query<{live: WorkflowScheme}>('SELECT live FROM workflow_schemes WHERE project_id=$1', [project.id]);
    const flow = scheme!.live.workflows[0]!;
    const approved = scheme!.live.statuses.find(status => status.category === 'done')!;
    const declined = scheme!.live.statuses.find(status => status.category === 'todo')!;
    await pool.query(`INSERT INTO workflow_approval_rounds(project_id,issue_id,workflow_id,status_id,approved_status_id,
      declined_status_id,name,state,requested_at,completed_at,latest)
      SELECT i.project_id,i.id,$2,i.status_id,$3,$4,'Согласование годовой поставки',
        CASE WHEN i.number%4=0 THEN 'declined' ELSE 'approved' END,
        statement_timestamp()-interval '680 days'+interval '1 minute'*(i.number+140000*(run-1)),
        statement_timestamp()-interval '679 days'+interval '1 minute'*(i.number+140000*(run-1)),run=5
      FROM issues i CROSS JOIN generate_series(1,5) run
      WHERE i.project_id=$1 AND i.number<=100000`, [project.id, flow.id, approved.id, declined.id]);
    await pool.query(`INSERT INTO workflow_approval_people(round_id,user_id,decision,decided_at)
      SELECT id,$2,CASE WHEN state='declined' THEN 'decline' ELSE 'approve' END,completed_at
      FROM workflow_approval_rounds WHERE project_id=$1`, [project.id, project.ownerId]);
    await pool.query(`INSERT INTO workflow_approval_search(project_id,issue_id,round_id,state,approver_ids)
      SELECT project_id,issue_id,id,state,ARRAY[$2]::uuid[] FROM workflow_approval_rounds WHERE project_id=$1 AND latest`,
    [project.id, project.ownerId]);
    const {rows: [restricted]} = await pool.query<{id: string}>(`INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Конфиденциальные согласования',ARRAY['role:admin']) RETURNING id`, [project.id]);
    await pool.query(`UPDATE issues SET security_level_id=$2
      WHERE project_id=$1 AND number BETWEEN 90001 AND 100000 AND number%10<>0`, [project.id, restricted!.id]);
  },
};
const p95 = (times: number[]) => [...times].sort((a,b) => a-b)[Math.ceil(times.length*.95)-1]!;

for (const mode of perfStatsModes()) for (let run = 1; run <= 3; run++) {
  test(`500,000 approval rounds, project page and restricted history (${mode} run ${run})`, {timeout: 360_000}, async t => {
    const f = await issueFixture(t, undefined, dataset);
    const project = await perfProject(f.db.pool, key);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin'),($1,$3,'member')", [project.id, f.admin.id, f.member.id]);
    await analyzePerfTables(f.db.pool, mode, tables);
    const history = '/projects/' + project.id + '/approvals?view=completed';
    const results = [f.admin, f.member];
    const allowedKeys = Array.from({length: 50}, (_, index) => key + '-' + (100000-index*10));
    const measured = [];
    for (const actor of results) {
      const times = [];
      for (let sample = 0; sample < 25; sample++) {
        const start = performance.now();
        const page = await response<{items: WorkflowApprovalRound[]; nextCursor: string}>(await f.request(actor, history), 200);
        if (sample >= 4) times.push(performance.now()-start);
        assert.equal(page.items.length, 50);
        assert.ok(page.nextCursor);
        if (actor === f.member) assert.deepEqual(page.items.map(item => item.key), allowedKeys);
        else assert.equal(page.items[1]?.key, key + '-99999');
      }
      measured.push(p95(times));
    }
    t.diagnostic(`${mode} run ${run}: approvals page p95 ${measured[0]!.toFixed(2)} ms, restricted approvals page p95 ${measured[1]!.toFixed(2)} ms`);
    assert.ok(measured[0]! < 100);
    assert.ok(measured[1]! < 100);
  });
}
