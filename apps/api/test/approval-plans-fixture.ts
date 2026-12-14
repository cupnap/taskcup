import {randomBytes} from 'node:crypto';
import type {WorkflowScheme} from '@taskcup/shared';
import {tokenHash} from '../src/core';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import type {issueFixture} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze} from './perf-stats';

const key = 'APPL';
const size = 200_000;
const tables = ['issues', 'users', 'project_members', 'permission_levels', 'query_document_issue_rows',
  'workflow_approval_rounds', 'workflow_approval_people', 'workflow_approval_search', 'permission_scope_changes'];
const matchingNumbers = Array.from({length: Math.floor((size - 17) / 6000) + 1}, (_, index) => 17 + 6000 * index);

export const approvalPlanDataset: TestDataset = {
  name: 'approvalplans200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const project = await seedPerfIssues(pool, key, 0, {analyze: false});
    const {rows: participants} = await pool.query<{id: string}>(`
      WITH created AS (
        INSERT INTO users(name,email)
        SELECT 'Согласующий поставки '||n,'demo-approver-'||lpad(n::text,2,'0')||'@example.test'
        FROM generate_series(1,60) n RETURNING id,email
      ) SELECT id FROM created ORDER BY email`);
    const people = participants.map(({id}) => id);
    await pool.query(`INSERT INTO project_members(project_id,user_id,role)
      SELECT $1,id,'viewer' FROM unnest($2::uuid[]) id`, [project.id, people]);
    const {rows: [scheme]} = await pool.query<{live: WorkflowScheme}>(
      'SELECT live FROM workflow_schemes WHERE project_id=$1', [project.id],
    );
    const live = scheme!.live;
    const review = live.statuses.find(status => status.category === 'in_progress')!.id;
    const done = live.statuses.find(status => status.category === 'done')!.id;
    const todo = live.statuses.find(status => status.category === 'todo')!.id;
    const flow = live.workflows[0]!;
    for (const to of [done, todo])
      if (!flow.transitions.some(edge => edge.to === to && (edge.from === null || edge.from === review)))
        flow.transitions.push({from: review, to, name: 'Результат проверки ' + to.slice(0, 4)});
    flow.approvals = [{
      statusId: review, name: 'Согласование поставки', approverIds: people.slice(0, 2),
      approvedStatusId: done, declinedStatusId: todo,
    }];
    await pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [project.id, JSON.stringify(live)]);
    await seedPerfIssues(pool, key, size, {analyze: false, issueValues: {statusId: review}});
    await pool.query(`INSERT INTO workflow_approval_rounds(project_id,issue_id,workflow_id,status_id,approved_status_id,
        declined_status_id,name,requested_at)
      SELECT project_id,id,$2,$3,$4,$5,'Согласование поставки',now()-interval '1 minute'*number
      FROM issues WHERE project_id=$1`, [project.id, flow.id, review, done, todo]);
    // Two regular signatories, 1–3 drawn from the rest of the department, and
    // one specialist assigned only to shipments requiring a separate check.
    await pool.query(`INSERT INTO workflow_approval_people(round_id,user_id,decision,decided_at)
      SELECT r.id,u.id,CASE WHEN u.id=$2 AND i.number%2=0 THEN 'approve' END,
        CASE WHEN u.id=$2 AND i.number%2=0 THEN now() END
      FROM workflow_approval_rounds r JOIN issues i ON i.id=r.issue_id CROSS JOIN unnest(ARRAY[$2,$3]::uuid[]) u(id)
      WHERE r.project_id=$1`, [project.id, people[0], people[1]]);
    await pool.query(`INSERT INTO workflow_approval_people(round_id,user_id)
      SELECT r.id,($2::uuid[])[1+((i.number*7+k*13)%57)] FROM workflow_approval_rounds r JOIN issues i ON i.id=r.issue_id
      CROSS JOIN generate_series(1,3) k WHERE r.project_id=$1 AND k<=1+i.number%3 ON CONFLICT DO NOTHING`,
    [project.id, people.slice(2, 59)]);
    await pool.query(`INSERT INTO workflow_approval_people(round_id,user_id)
      SELECT r.id,$2 FROM workflow_approval_rounds r JOIN issues i ON i.id=r.issue_id
      WHERE r.project_id=$1 AND i.number=ANY($3::int[])`, [project.id, people[59], matchingNumbers]);
    await pool.query(`INSERT INTO workflow_approval_search(project_id,issue_id,round_id,state,approver_ids)
      SELECT r.project_id,r.issue_id,r.id,r.state,array_agg(a.user_id ORDER BY a.user_id)
      FROM workflow_approval_rounds r JOIN workflow_approval_people a ON a.round_id=r.id
      WHERE r.project_id=$1 GROUP BY r.id`, [project.id]);
    const {rows: [restricted]} = await pool.query<{id: string}>(`INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Закрытые поставки',ARRAY['role:admin']) RETURNING id`, [project.id]);
    await pool.query(`UPDATE issues SET security_level_id=$2
      WHERE project_id=$1 AND number=ANY($3::int[])`, [project.id, restricted!.id, matchingNumbers.filter((_, n) => n % 2)]);
    // Historical security edits across the project. Seed the retained version
    // per work item directly so the test measures the delta read.
    await pool.query(`WITH checkpoint AS (
        UPDATE permission_change_epoch SET epoch=epoch+$2 RETURNING epoch
      )
      INSERT INTO permission_scope_changes(kind,subject,target,epoch)
      SELECT 'issue',id,'00000000-0000-0000-0000-000000000000',epoch-$2+i.number
      FROM issues i CROSS JOIN checkpoint WHERE i.project_id=$1
      ON CONFLICT DO NOTHING`, [project.id, size]);
  },
};

export async function approvalPlanFixture(f: Awaited<ReturnType<typeof issueFixture>>, mode: 'stale' | 'fresh') {
  const {pool} = f.db;
  const project = await perfProject(pool, key);
  const {rows: [specialist]} = await pool.query<{id: string}>(
    "SELECT id FROM users WHERE email='demo-approver-60@example.test'",
  );
  const token = randomBytes(32).toString('hex');
  await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
    [specialist!.id, tokenHash(token)]);
  await pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'admin')", [project.id, f.admin.id]);
  await analyzePerfTables(pool, mode, tables);
  const splitKeys = (hidden: number) => matchingNumbers.filter((_, n) => n % 2 === hidden).map(number => key + '-' + number);
  return {
    project, rareApprover: {id: specialist!.id, cookie: 'taskcup_session=' + token},
    visibleKeys: splitKeys(0), hiddenKeys: splitKeys(1),
  };
}
