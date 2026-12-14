import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {WorkflowScheme, WorkflowState} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const key = 'REPB';
const size = 200_000;
const tables = ['issues', 'users', 'project_members', 'workflow_approval_rounds', 'workflow_approval_people', 'workflow_approval_search'];
const dataset: TestDataset = {
  name: 'pubapprovals200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const project = await seedPerfIssues(pool, key, size, {analyze: false});
    const {rows: people} = await pool.query<{id: string}>(`WITH created AS (
      INSERT INTO users(name,email)
      SELECT 'Согласующий '||n,'repb'||lpad(n::text,2,'0')||'@example.test' FROM generate_series(1,60) n RETURNING id,email
    ) SELECT id FROM created ORDER BY email`);
    await pool.query(`INSERT INTO project_members(project_id,user_id,role) SELECT $1,id,'viewer' FROM unnest($2::uuid[]) id`,
      [project.id, people.map(p => p.id)]);
    const {rows: [scheme]} = await pool.query<{live: WorkflowScheme}>('SELECT live FROM workflow_schemes WHERE project_id=$1', [project.id]);
    const live = scheme!.live;
    const review = live.statuses.find(s => s.category === 'in_progress')!.id;
    const done = live.statuses.find(s => s.category === 'done')!.id;
    const todo = live.statuses.find(s => s.category === 'todo')!.id;
    const flow = live.workflows[0]!;
    for (const to of [done, todo])
      if (!flow.transitions.some(e => e.to === to && (e.from === null || e.from === review)))
        flow.transitions.push({from: review, to, name: 'Исход ' + to.slice(0, 4)});
    flow.approvals = [{statusId: review, name: 'Согласование поставки', approverIds: [people[0]!.id, people[1]!.id],
      approvedStatusId: done, declinedStatusId: todo}];
    await pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [project.id, JSON.stringify(live)]);
    await pool.query('UPDATE issues SET status_id=$2 WHERE project_id=$1', [project.id, review]);
    await pool.query(`INSERT INTO workflow_approval_rounds(project_id,issue_id,workflow_id,status_id,approved_status_id,
        declined_status_id,name,state,requested_at,latest)
      SELECT i.project_id,i.id,$2,$3,$4,$5,'Согласование поставки','pending',now()-interval '1 minute'*i.number,true
      FROM issues i WHERE i.project_id=$1`, [project.id, flow.id, review, done, todo]);
    await pool.query(`INSERT INTO workflow_approval_people(round_id,user_id,decision,decided_at)
      SELECT r.id,u.id,CASE WHEN u.id=$2 AND i.number%2=0 THEN 'approve' END,CASE WHEN u.id=$2 AND i.number%2=0 THEN now() END
      FROM workflow_approval_rounds r JOIN issues i ON i.id=r.issue_id CROSS JOIN unnest(ARRAY[$2,$3]::uuid[]) u(id)
      WHERE r.project_id=$1`, [project.id, people[0]!.id, people[1]!.id]);
    await pool.query(`INSERT INTO workflow_approval_search(project_id,issue_id,round_id,state,approver_ids)
      SELECT project_id,issue_id,id,'pending',ARRAY(SELECT x FROM unnest(ARRAY[$2,$3]::uuid[]) x ORDER BY x)
      FROM workflow_approval_rounds WHERE project_id=$1`, [project.id, people[0]!.id, people[1]!.id]);
  },
};
const p95 = (t: number[]) => t.length ? [...t].sort((a, b) => a - b)[Math.ceil(t.length * .95) - 1]! : NaN;

for (const mode of perfStatsModes()) {
  test(`Workflow publication rebuilds ${size} open rounds without blocking work item edits (${mode})`, {timeout: 3_600_000}, async t => {
    const f = await issueFixture(t, undefined, dataset);
    const project = await perfProject(f.db.pool, key);
    await f.db.pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'admin')", [project.id, f.admin.id]);
    await analyzePerfTables(f.db.pool, mode, tables);
    const {rows: ppl} = await f.db.pool.query<{id: string}>("SELECT id FROM users WHERE email LIKE 'repb%@example.test' ORDER BY email");
    const route = '/projects/' + project.id + '/workflow';
    const failures: string[] = [];
    for (let run = 1; run <= 3; run++) {
      const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
      const step = live.workflows[0]!.approvals![0]!;
      const roster = run % 2 ? [ppl[2]!.id, ppl[3]!.id] : [ppl[0]!.id, ppl[1]!.id];
      step.approverIds = roster;
      const saved = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
      const {rows: [outbox]} = await f.db.pool.query<{position: string}>(
        'SELECT coalesce(max(position),0) AS position FROM outbox_events',
      );
      let finished = false;
      const edits: number[] = [];
      const editStatus = new Map<number, number>();
      const load = (async () => {
        let n = 0;
        while (!finished) {
          const issueKey = key + '-' + (1 + ((n * 7919) % size));
          const s = performance.now();
          const r = await f.request(f.admin, '/issues/' + issueKey, 'PATCH', {title: 'Правка во время публикации ' + run + '/' + n});
          await r.text();
          edits.push(performance.now() - s);
          editStatus.set(r.status, (editStatus.get(r.status) ?? 0) + 1);
          n++;
          await delay(15);
        }
      })();
      const {status,body,elapsed,reconciled} = await (async () => {
        const started = performance.now();
        const pub = await f.request(f.admin, route + '/publish', 'POST', {version: saved.version});
        const body = (await pub.text()).slice(0, 300);
        const elapsed = performance.now() - started;
        if (pub.status === 200) {
          // Keep the edit load active until reconciliation commits on a shared runner.
          const deadline = Date.now() + 600_000;
          const values = [project.id, saved.version + 1];
          while (Date.now() < deadline) {
            if ((await f.db.pool.query(`SELECT 1 FROM outbox_events WHERE type='workflow.published'
              AND payload->>'projectId'=$1 AND (payload->>'version')::int=$2 LIMIT 1`, values)).rowCount)
              return {status:pub.status,body,elapsed,reconciled:true};
            await delay(500);
          }
        }
        return {status:pub.status,body,elapsed,reconciled:false};
      })().finally(async () => {finished = true; await load;});
      const {rows: [counts]} = await f.db.pool.query<{pending: number; cancelled: number; rebuilt: number}>(`
        SELECT (SELECT count(*)::int FROM workflow_approval_rounds WHERE project_id=$1 AND state='pending') pending,
          (SELECT count(*)::int FROM workflow_approval_rounds WHERE project_id=$1 AND state='cancelled') cancelled,
          (SELECT count(*)::int FROM workflow_approval_search WHERE project_id=$1 AND state='pending'
            AND approver_ids @> $2::uuid[] AND cardinality(approver_ids)=2) rebuilt`, [project.id, roster]);
      const {rows: events} = await f.db.pool.query<{type: string; count: number}>(`SELECT type,count(*)::int count
        FROM outbox_events WHERE position>$1 AND payload->>'projectId'=$2
        AND (type='workflow.published' OR type LIKE 'workflow.approval.%') GROUP BY type ORDER BY type`,
      [outbox!.position,project.id]);
      const line = `REPUBLISH ${mode} run ${run}: publish ${status} in ${elapsed.toFixed(0)} ms; concurrent edits n=${edits.length} p95 ${p95(edits).toFixed(1)} ms statuses ${JSON.stringify([...editStatus])}; rounds ${JSON.stringify(counts)}; events ${JSON.stringify(events)}; body ${status >= 300 ? body : ''}`;
      console.log(line);
      if (!reconciled || elapsed > 1000 || !(p95(edits) <= 300) || editStatus.size !== 1 || !editStatus.has(200)
          || counts?.pending !== size || counts.rebuilt !== size || counts.cancelled !== run * size ||
          events.length !== 1 || events[0]?.type !== 'workflow.published' || events[0].count !== 1) failures.push(line);
      if (!reconciled && status === 200) break;
    }
    assert.deepEqual(failures, []);
  });
}
