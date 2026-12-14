import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import type {Issue, IssueOptions, WorkflowApprovalRound, WorkflowState} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {seedPerfIssues} from '../src/seed-perf';
import {createTestServer} from './harness';
import {issueFixture, response} from './issues-fixture';
import {until} from './approval-common';

test('approver search orders whole rosters by display name and follows concurrent changes to either source', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query(`UPDATE users SET name=CASE id WHEN $1 THEN 'Борис Юдин' ELSE 'Яна Семёнова' END
    WHERE id=ANY(ARRAY[$1,$2]::uuid[])`, [f.member.id, f.viewer.id]);
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const statusId = statuses.find(status => status.category === 'in_progress')!.id;
  const route = '/projects/' + f.main.id + '/workflow';
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  live.workflows[0]!.approvals = [{
    name: 'Согласовать поставку на склад', statusId, approverIds: [f.member.id, f.viewer.id],
    approvedStatusId: statuses.find(status => status.category === 'done')!.id,
    declinedStatusId: statuses.find(status => status.category === 'todo')!.id,
  }];
  const {version: draft} = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
  await response(await f.request(f.admin, route + '/publish', 'POST', {version: draft}), 200);
  const create = async (title: string, inReview: boolean) => response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title, ...(inReview && {statusId}),
  }), 201);
  const first = await create('Согласовать поставку', true);
  const second = await create('Согласовать сроки', true);
  const empty = await create('Пока не передано на согласование', false);
  assert.equal(await until(async()=> (await f.db.pool.query(`
    SELECT FROM workflow_approval_search WHERE project_id=$1 AND issue_id=ANY($2::uuid[]) AND cardinality(approver_ids)=2`,
  [f.main.id,[first.id,second.id]])).rowCount===2),true);
  async function changeRoster(issue: Issue, approverIds: string[]) {
    const path = '/issues/' + issue.key + '/approvals';
    const {items: [round]} = await response<{items: WorkflowApprovalRound[]}>(await f.request(f.admin, path), 200);
    return response<WorkflowApprovalRound>(await f.request(f.admin, path + '/' + round!.id + '/people', 'PUT', {
      version: round!.version, approverIds,
    }), 200);
  }
  const search = async (q: string) => {
    const {items} = await response<{items: {key: string}[]}>(await f.request(f.member,
      '/query/search?' + new URLSearchParams({q})), 200);
    return items.map(item => item.key);
  };
  await changeRoster(second, [f.viewer.id]);
  const byViewer = 'approver = "' + f.viewer.id + '"';
  assert.deepEqual(await search(byViewer + ' ORDER BY approver'), [first.key, second.key]);
  assert.deepEqual(await search(byViewer + ' ORDER BY approver DESC'), [second.key, first.key]);
  assert.deepEqual(await search('approver != currentUser()'), [second.key]);
  assert.deepEqual(await search('approver IS EMPTY ORDER BY approvalStatus'), [empty.key]);
  await Promise.all([
    f.db.pool.query("UPDATE users SET name='Алексей Морозов' WHERE id=$1", [f.viewer.id]),
    changeRoster(first, [f.member.id]),
  ]);
  assert.deepEqual(await search('approver = "Яна Семёнова"'), []);
  assert.deepEqual(await search('approver = "алексей морозов"'), [second.key]);
  assert.deepEqual(await search('approvalStatus = pending ORDER BY approver'), [second.key, first.key]);
  const hidden = await response<{items: unknown[]}>(await f.request(f.outsider,
    '/query/search?' + new URLSearchParams({q: byViewer + ' ORDER BY approver'})), 200);
  assert.deepEqual(hidden.items, []);
  for (const q of ['approver = currentUser(1)', 'approvalStatus = неизвестно']) {
    const invalid = await response<{error: {code: string}}>(await f.request(f.member,
      '/query/search?' + new URLSearchParams({q})), 400);
    assert.equal(invalid.error.code, 'TQL_INVALID');
  }
});

test('approval ordering migration fills existing search rows with the least current display name', async t => {
  const f = await createTestServer(async () => {
    const pool = new Pool({connectionString: process.env.DATABASE_URL});
    try {
      const project = await seedPerfIssues(pool, 'UPRV', 2);
      const {rows} = await pool.query<{id: string}>(`INSERT INTO users(name,email)
        VALUES('Редактор Политики','roman@example.test'),('Администратор Согласований','anna@example.test') RETURNING id`);
      await pool.query(`WITH rounds AS (
          INSERT INTO workflow_approval_rounds(project_id,issue_id,workflow_id,status_id,approved_status_id,declined_status_id,name)
          SELECT i.project_id,i.id,(s.live->'workflows'->0->>'id')::uuid,i.status_id,
            (s.live->'statuses'->2->>'id')::uuid,(s.live->'statuses'->0->>'id')::uuid,'Проверить бюджет'
          FROM issues i JOIN workflow_schemes s USING(project_id) WHERE i.project_id=$1 AND i.number=1
          RETURNING id,project_id,issue_id,state
        )
        INSERT INTO workflow_approval_search(project_id,issue_id,round_id,state,approver_ids)
        SELECT project_id,issue_id,id,state,$2 FROM rounds`, [project.id, rows.map(person => person.id)]);
    } finally { await pool.end(); }
    return createApp();
  }, undefined, '3965');
  t.after(f.close);
  const {rows} = await f.db.pool.query('SELECT approver_name,state FROM workflow_approval_search');
  assert.deepEqual(rows, [{approver_name: 'администратор согласований', state: 'pending'}]);
});
