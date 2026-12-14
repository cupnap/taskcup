import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, IssueOptions, IssueTransition, WorkflowScheme, WorkflowState} from '@taskcup/shared';
import {issueFixture, response, type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function configure(f: Fixture, change: (scheme: WorkflowScheme) => void) {
  const {rows: [row]} = await f.db.pool.query<{live: WorkflowScheme}>('SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id]);
  change(row!.live);
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, row!.live]);
}
async function hide(f: Fixture, issue: Issue) {
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST',
    {name: 'Служба безопасности', principals: ['role:admin']}), 201);
  await response(await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id}), 204);
}
const tql = async (f: Fixture, who: IssueTestUser, q: string) =>
  (await response<{items: {key: string}[]; count: number}>(await f.request(who, '/query/search?' + new URLSearchParams({q})), 200));

test('publishing a workflow that moves only hidden issues broadcasts nothing derived from them, and TQL sees the new status', async (t) => {
  const f = await issueFixture(t);
  const route = '/projects/' + f.main.id + '/workflow';
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const working = statuses.find((s) => s.category === 'in_progress')!;
  const secret = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Проверка утечки накладных', statusId: working.id}), 201);
  await hide(f, secret);
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const review = {id: randomUUID(), name: 'На согласовании', category: 'in_progress' as const, color: '#3366cc'};
  live.statuses = [...live.statuses.filter(({id}) => id !== working.id), review];
  const flow = live.workflows[0]!;
  flow.statusIds = live.statuses.map(({id}) => id);
  flow.transitions = [...flow.transitions.filter(({from, to}) => from !== working.id && to !== working.id),
    {from: null, to: review.id, name: 'На согласование'}];
  const saved = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
  const published = await response<WorkflowState>(await f.request(f.admin, route + '/publish', 'POST',
    {version: saved.version, moves: {[working.id]: review.id}}), 200);
  const {rows} = await f.db.pool.query("SELECT payload FROM outbox_events WHERE type='workflow.published' AND payload->>'projectId'=$1", [f.main.id]);
  assert.deepEqual(rows.map((r) => r.payload), [{projectId: f.main.id, version: published.version}]);
  const q = 'status = "На согласовании"';
  assert.deepEqual((await tql(f, f.admin, q)).items.map((i) => i.key), [secret.key]);
  assert.deepEqual(await tql(f, f.member, q), {items: [], count: 0, nextCursor: null});
});

test('assign-to-current-user post-function never assigns a user without issue.assignable', async (t) => {
  const f = await issueFixture(t);
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const done = statuses.find((s) => s.category === 'done')!;
  await configure(f, (s) => {s.workflows[0]!.transitions.find((e) => e.to === done.id)!.assignment = 'current';});
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:viewer') WHERE action='issue.transition'");
  for (const [who, assigned] of [[f.viewer, false], [f.member, true]] as const) {
    const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Закрыть приёмку партии', assigneeId: f.admin.id}), 201);
    const closed = await response<Issue>(await f.request(who, '/issues/' + issue.key, 'PATCH', {statusId: done.id}), 200);
    assert.equal(closed.statusId, done.id);
    assert.equal(closed.assigneeId, assigned ? who.id : f.admin.id);
  }
});

test('a transition condition evaluates issue principals such as the assignee from the permission scheme', async (t) => {
  const f = await issueFixture(t);
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const done = statuses.find((s) => s.category === 'done')!;
  await configure(f, (s) => {s.workflows[0]!.transitions.find((e) => e.to === done.id)!.permission = 'issue.delete';});
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['assignee'] WHERE action='issue.delete'");
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Списать повреждённый груз', assigneeId: f.member.id}), 201);
  const url = '/issues/' + issue.key;
  const targets = async (who: IssueTestUser) =>
    (await response<IssueTransition[]>(await f.request(who, url + '/transitions'), 200)).map((s) => s.id);
  assert.ok(!(await targets(f.admin)).includes(done.id));
  assert.ok((await targets(f.member)).includes(done.id));
  assert.equal((await response<Issue>(await f.request(f.member, url, 'PATCH', {statusId: done.id}), 200)).statusId, done.id);
});
