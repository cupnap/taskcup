import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, IssueConfigProject, IssueOptions, WorkflowState} from '@taskcup/shared';
import {Client, Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {DiagnosticTelemetry} from '../src/core/diagnostics/telemetry';
import {MailNotices} from '../src/modules/mail';
import {ApprovalPublicationWorker} from '../src/modules/workflow/approval-publication';
import {WebhookProjection} from '../src/modules/webhooks';
import {seedPerfIssues} from '../src/seed-perf';
import {createTestServer} from './harness';
import {waitForIssueConfigMigration} from './fixtures/issue-config-migration';
import {issueFixture, response} from './issues-fixture';
import {pause, transferBatch, until} from './approval-common';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function configure(f: Fixture, startsInReview = false, projectId = f.main.id, approverIds = [f.member.id, f.viewer.id]) {
  const route = '/projects/' + projectId + '/workflow';
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, '/projects/' + projectId + '/issue-options'), 200);
  const review = statuses.find(status => status.category === 'in_progress')!;
  const done = statuses.find(status => status.category === 'done')!;
  const returned = statuses.find(status => status.category === 'todo')!;
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const [flow] = live.workflows;
  if (startsInReview) flow!.initialStatusId = review.id;
  Object.assign(flow!, {approvals: [{
    statusId: review.id, name: 'Согласующие закупки', approverIds,
    approvedStatusId: done.id, declinedStatusId: returned.id,
  }]});
  const saved = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
  await response(await f.request(f.admin, route + '/publish', 'POST', {version: saved.version}), 200);
  return {review, done, returned, route};
}

type Round = {id: string; version: number; state: string; canVote: boolean; canManage: boolean;
  needsApprovers?: boolean; approvals: Array<{id: string; decision: string | null}>};
type Rounds = {items: Round[]};
const required = 'workflow.approval.required';
const completed = 'workflow.approval.completed';

async function republish(f: Fixture, route: string, change: (live: WorkflowState['live']) => void,
  moves: Record<string, string> = {}) {
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  change(live);
  const {version: draft} = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
  return response<WorkflowState>(await f.request(f.admin, route + '/publish', 'POST', {version: draft, moves}), 200);
}

async function approvalSearch(f: Fixture, q: string) {
  const {items} = await response<{items: {key: string}[]}>(await f.request(f.admin,
    '/query/search?' + new URLSearchParams({q})), 200);
  return items.map(item => item.key);
}

async function cancellationRecorded(f: Fixture, issueId: string, roundId: string, ownEvent = true) {
  assert.equal((await f.db.pool.query(`SELECT 1 FROM issue_history
    WHERE issue_id=$1 AND field='approvalStatus' AND new_value='"cancelled"'::jsonb`, [issueId])).rowCount, 1);
  assert.equal((await f.db.pool.query(`SELECT 1 FROM outbox_events WHERE type=$1
    AND payload->>'approvalId'=$2 AND payload->>'state'='cancelled'`, [completed, roundId])).rowCount, Number(ownEvent));
}

function waitForPublication(f: Fixture, version: number) {
  return waitFor(async () => !!(await f.db.pool.query(`SELECT 1 FROM outbox_events WHERE type='workflow.published'
    AND payload->>'projectId'=$1 AND (payload->>'version')::int=$2`, [f.main.id, version])).rowCount);
}

test('publication replaces a changed approval round before ordinary transitions can bypass it', async t => {
  const f = await issueFixture(t);
  const {review, done, returned, route} = await configure(f);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Согласовать смету закупок', statusId: review.id}), 201);
  const detail = '/issues/' + issue.key;
  const rounds = async () => (await response<Rounds>(await f.request(f.member, detail + '/approvals'), 200)).items;
  const [before] = await rounds();
  const vote = (actor: typeof f.member, id: string) => f.request(actor, detail + '/approvals/' + id + '/decision', 'POST', {decision: 'approve'});
  const pause = await f.db.pool.connect();
  await pause.query("SELECT pg_advisory_lock(hashtext('workflow.approval.publication'))");
  let version: number;
  try {
    // Both publications commit while the background worker is unavailable. A roster-only
    // change leaves the targets intact and still invalidates votes on the original round.
    const first = await republish(f, route, live => {live.workflows[0]!.approvals![0]!.approverIds = [f.member.id];});
    assert.equal((await rounds()).find(round => round.id === before!.id)?.state, 'pending');
    await response(await vote(f.member, before!.id), 409);
    await response(await f.request(f.admin, detail, 'PATCH', {statusId: done.id}), 409);
    const current = await republish(f, route, live => {
      const step = live.workflows[0]!.approvals![0]!;
      step.approverIds = [f.member.id, f.viewer.id];
      step.approvedStatusId = returned.id;
      step.declinedStatusId = done.id;
    });
    version = current.version;
    assert.equal(version, first.version + 2);
    await response(await vote(f.member, before!.id), 409);
  } finally {
    await pause.query("SELECT pg_advisory_unlock(hashtext('workflow.approval.publication'))");
    pause.release();
  }
  await waitForPublication(f, version);
  const after = await rounds();
  const current = after.find(round => round.state === 'pending')!;
  assert.notEqual(current.id, before!.id);
  assert.equal(after.find(round => round.id === before!.id)?.state, 'cancelled');
  await cancellationRecorded(f, issue.id, before!.id, false);
  await response(await vote(f.member, before!.id), 409);
  await response(await vote(f.member, current.id), 201);
  await response(await vote(f.viewer, current.id), 201);
  assert.equal((await response<Issue>(await f.request(f.admin, detail), 200)).statusId, returned.id);
});

test('final approval and publication serialize without losing the outcome or exposing an ordinary transition', async t => {
  const f = await issueFixture(t);
  const {review, done, returned, route} = await configure(f);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST',
    {title: 'Подтвердить смету перед заменой маршрута', statusId: review.id}), 201);
  const detail = '/issues/' + issue.key;
  const approvalUrl = detail + '/approvals';
  const [round] = (await response<Rounds>(await f.request(f.admin, approvalUrl), 200)).items;
  const vote = (actor: typeof f.member, id: string) => f.request(actor, approvalUrl + '/' + id + '/decision', 'POST', {decision: 'approve'});
  await response(await vote(f.member, round!.id), 201);
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const step = live.workflows[0]!.approvals![0]!;
  [step.approvedStatusId, step.declinedStatusId] = [returned.id, done.id];
  const draft = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
  const [published, lastVote] = await Promise.all([
    f.request(f.admin, route + '/publish', 'POST', {version: draft.version}),
    vote(f.viewer, round!.id),
  ]);
  const result = await response<WorkflowState>(published, 200);
  await waitForPublication(f, result.version);
  const {items} = await response<Rounds>(await f.request(f.admin, approvalUrl), 200);
  if (lastVote.status === 201) {
    assert.equal((await response<Round>(lastVote, 201)).state, 'approved');
    assert.deepEqual(items.map(item => item.state), ['approved']);
    assert.equal((await response<Issue>(await f.request(f.admin, detail), 200)).statusId, done.id);
  } else {
    await response(lastVote, 409);
    await response(await f.request(f.admin, detail, 'PATCH', {statusId: done.id}), 409);
    assert.deepEqual(items.map(item => item.state).sort(), ['cancelled', 'pending']);
    assert.equal((await response<Issue>(await f.request(f.admin, detail), 200)).statusId, review.id);
  }
});

test('removing a workflow approval clears pending search and inbox while retaining cancellation history', async t => {
  const f = await issueFixture(t);
  const {review, done, route} = await configure(f);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Согласовать договор поставки', statusId: review.id}), 201);
  const detail = '/issues/' + issue.key + '/approvals';
  const [before] = (await response<Rounds>(await f.request(f.member, detail), 200)).items;
  const published = await republish(f, route, live => { live.workflows[0]!.approvals = []; });
  await waitForPublication(f, published.version);
  const [after] = (await response<Rounds>(await f.request(f.member, detail), 200)).items;
  assert.deepEqual([after?.id, after?.state, after?.canVote, after?.canManage], [before!.id, 'cancelled', false, false]);
  const inbox = '/projects/' + f.main.id + '/approvals?view=mine';
  assert.deepEqual((await response<Rounds>(await f.request(f.member, inbox), 200)).items, []);
  assert.deepEqual(await approvalSearch(f, 'approvalStatus = pending'), []);
  await cancellationRecorded(f, issue.id, before!.id, false);
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {statusId: done.id}), 200);
});

test('moving a work item cancels its source round and starts the destination workflow approval', async t => {
  const f = await issueFixture(t);
  const {review} = await configure(f);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Перенести согласование серверов', statusId: review.id}), 201);
  const [original] = (await response<Rounds>(await f.request(f.admin, '/issues/' + issue.key + '/approvals'), 200)).items;
  const target = await f.project('PORT');
  const {review: next} = await configure(f, true, target.id, [f.admin.id]);
  const options = await response<IssueOptions>(await f.request(f.admin, '/projects/' + target.id + '/issue-options'), 200);
  const moved = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key + '/move', 'POST',
    {projectId: target.id, typeId: options.types.find(type => type.isDefault)!.id}), 200);
  assert.equal(moved.statusId, next.id);
  await cancellationRecorded(f, issue.id, original!.id);
  assert.deepEqual(await approvalSearch(f, 'approvalStatus = pending'), [moved.key]);
  const [active] = (await response<Rounds>(await f.request(f.admin, '/issues/' + moved.key + '/approvals'), 200)).items;
  assert.notEqual(active?.id, original!.id);
  assert.deepEqual(active?.approvals.map(person => person.id), [f.admin.id]);
  const {rows} = await f.db.pool.query<{project_id: string}>('SELECT project_id FROM workflow_approval_search WHERE issue_id=$1', [issue.id]);
  assert.deepEqual(rows, [{project_id: target.id}]);
});

test('migrating an occupied status closes its round and starts approval at the replacement status', async t => {
  const f = await issueFixture(t);
  const {review, returned, done, route} = await configure(f);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Согласовать списание имущества', statusId: review.id}), 201);
  const detail = '/issues/' + issue.key + '/approvals';
  const [original] = (await response<Rounds>(await f.request(f.admin, detail), 200)).items;
  const published = await republish(f, route, live => {
    const flow = live.workflows[0]!;
    live.statuses = live.statuses.filter(status => status.id !== review.id);
    flow.statusIds = flow.statusIds.filter(id => id !== review.id);
    flow.transitions = flow.transitions.filter(edge => edge.from !== review.id && edge.to !== review.id);
    flow.approvals = [{...flow.approvals![0]!, statusId: returned.id, approvedStatusId: done.id, declinedStatusId: done.id}];
    // The replacement still needs distinct outcome transitions.
    const third = {id: 'bc9927bc-f0b4-4a68-b49c-34826f143716', name: 'Отказано', category: 'todo' as const, color: '#336699'};
    live.statuses.push(third);
    flow.statusIds.push(third.id);
    flow.transitions.push({from: returned.id, to: third.id, name: 'Отклонить списание'});
    flow.approvals[0]!.declinedStatusId = third.id;
  }, {[review.id]: returned.id});
  await waitForPublication(f, published.version);
  await cancellationRecorded(f, issue.id, original!.id, false);
  const {items} = await response<Rounds>(await f.request(f.admin, detail), 200);
  assert.deepEqual(items.map(round => round.state).sort(), ['cancelled', 'pending']);
  assert.deepEqual(await approvalSearch(f, 'approvalStatus = pending'), [issue.key]);
});

test('issue configuration migrates pending rounds using the destination type workflow', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const {review, route} = await configure(f);
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const type = options.types.find(item => item.isDefault)!;
  const oldStatus = {id: randomUUID(), category: 'in_progress' as const, color: '#2563eb', name: 'Согласование складом'};
  await republish(f, route, live => {
    const base = live.workflows.find(flow => !flow.typeIds.length)!;
    live.statuses.push(oldStatus);
    live.workflows.push({...base, id: randomUUID(), name: 'Согласование остатков', typeIds: [type.id],
      statusIds: [...base.statusIds, oldStatus.id],
      transitions: [...base.transitions, {from: null, to: oldStatus.id, name: oldStatus.name}],
      approvals: [{...base.approvals![0]!, statusId: oldStatus.id}]});
  });
  const {id: replacement} = await response<{id: string}>(await f.request(f.admin, '/admin/issue-config/types', 'POST',
    {name: 'Обновление остатков', level: 'standard'}), 201);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST',
    {title: 'Утвердить остаток после сверки', statusId: oldStatus.id}), 201);
  const approvalUrl = '/issues/' + issue.key + '/approvals';
  const [original] = (await response<Rounds>(await f.request(f.admin, approvalUrl), 200)).items;
  const settings = '/projects/' + f.main.id + '/issue-config';
  const config = await response<IssueConfigProject>(await f.request(f.admin, settings), 200);
  const {id: scheme} = await response<{id: string}>(await f.request(f.admin, '/admin/issue-config/type-schemes', 'POST',
    {name: 'Обработка после сверки', memberIds: [replacement], defaultId: replacement}), 201);
  const source = type.catalogueId!;
  const {migrationId} = await response<{migrationId: string}>(await f.request(f.admin, settings, 'PUT', {
    version: config.version, typeSchemeId: scheme, prioritySchemeId: config.prioritySchemeId,
    typeReplacements: {[source]: replacement}, statusReplacements: {[source]: {[oldStatus.id]: review.id}},
  }), 200);
  await waitForIssueConfigMigration(f, migrationId, f.admin);
  await cancellationRecorded(f, issue.id, original!.id);
  assert.deepEqual((await response<Rounds>(await f.request(f.admin, approvalUrl), 200)).items.map(item => item.state).sort(),
    ['cancelled', 'pending']);
});

test('retiring an approval workflow through a type migration clears its pending round even when status stays the same', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const {review, route} = await configure(f);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const source = types.find(item => item.isDefault)!;
  await republish(f, route, live => {
    const base = live.workflows.find(flow => !flow.typeIds.length)!;
    live.workflows.push({...base, id: randomUUID(), name: 'Согласование в старой схеме', typeIds: [source.id]});
    base.approvals = [];
  });
  const {id: replacement} = await response<{id: string}>(await f.request(f.admin, '/admin/issue-config/types', 'POST',
    {name: 'Операционная заявка', level: 'standard'}), 201);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST',
    {title: 'Принять заявку без согласования после смены типа', statusId: review.id}), 201);
  const detail = '/issues/' + issue.key;
  const [original] = (await response<Rounds>(await f.request(f.admin, detail + '/approvals'), 200)).items;
  const settings = '/projects/' + f.main.id + '/issue-config';
  const config = await response<IssueConfigProject>(await f.request(f.admin, settings), 200);
  const {id: scheme} = await response<{id: string}>(await f.request(f.admin, '/admin/issue-config/type-schemes', 'POST',
    {name: 'Типы операционных заявок', memberIds: [replacement], defaultId: replacement}), 201);
  const {migrationId} = await response<{migrationId: string}>(await f.request(f.admin, settings, 'PUT', {
    version: config.version, typeSchemeId: scheme, prioritySchemeId: config.prioritySchemeId,
    typeReplacements: {[source.catalogueId!]: replacement},
  }), 200);
  await waitForIssueConfigMigration(f, migrationId, f.admin);
  assert.equal((await response<Issue>(await f.request(f.admin, detail), 200)).statusId, review.id);
  await cancellationRecorded(f, issue.id, original!.id);
  assert.deepEqual(await approvalSearch(f, 'approvalStatus = pending'), []);
});

test('revoked readers are dropped from the approval roster and an empty round remains actionable', async t => {
  const f = await issueFixture(t);
  const {review, done} = await configure(f);
  const create = (title: string) => f.request(f.admin, f.list, 'POST', {title, statusId: review.id}).then(result => response<Issue>(result, 201));
  const issue = await create('Согласовать отпуск');
  const url = '/issues/' + issue.key + '/approvals';
  const [original] = (await response<Rounds>(await f.request(f.admin, url), 200)).items;
  await waitFor(async()=> (await f.db.pool.query('SELECT FROM workflow_approval_people WHERE round_id=$1',[original!.id])).rowCount===2);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [f.main.id, f.viewer.id]);
  const [remaining] = (await response<Rounds>(await f.request(f.admin, url), 200)).items;
  assert.deepEqual(remaining?.approvals.map(person => person.id), [f.member.id]);
  await response(await f.request(f.admin, url + '/' + original!.id + '/people', 'PUT',
    {version: remaining!.version, approverIds: remaining!.approvals.map(person => person.id)}), 200);
  const approved = await response<Round>(await f.request(f.member, url + '/' + original!.id + '/decision', 'POST', {decision: 'approve'}), 201);
  assert.equal(approved.state, 'approved');
  assert.equal((await f.db.pool.query("SELECT 1 FROM issue_history WHERE issue_id=$1 AND field='approvalPeople'", [issue.id])).rowCount, 1);

  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [f.main.id, f.member.id]);
  const empty = await create('Согласующие потеряли доступ к проекту');
  const emptyUrl = '/issues/' + empty.key + '/approvals';
  const [blocked] = (await response<Rounds>(await f.request(f.admin, emptyUrl), 200)).items;
  assert.deepEqual([blocked?.needsApprovers, blocked?.canManage, blocked?.approvals], [true, true, []]);
  await response(await f.request(f.admin, '/issues/' + empty.key, 'PATCH', {statusId: done.id}), 409);
  const assigned = await response<Round>(await f.request(f.admin, emptyUrl + '/' + blocked!.id + '/people', 'PUT',
    {version: blocked!.version, approverIds: [f.admin.id]}), 200);
  assert.equal(assigned.canVote, true);
});

test('a committed security change reconciles the approval inbox, search projection and roster history', async t => {
  const f = await issueFixture(t);
  const {review, done} = await configure(f);
  const fill = await pause(f,'workflow.approval.roster.fill');
  const reconciliation = await pause(f,'workflow.approval.reconciliation');
  t.after(()=>fill.end());
  t.after(()=>reconciliation.end());
  await fill.hold();
  await reconciliation.hold();
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST',
    {title: 'Ограничить доступ к согласованию бюджета', statusId: review.id}), 201);
  const detail = '/issues/' + issue.key;
  const [round] = (await response<Rounds>(await f.request(f.admin, detail + '/approvals'), 200)).items;
  const signed = await response<Round>(await f.request(f.member, detail + '/approvals/' + round!.id + '/decision', 'POST',
    {decision: 'approve'}), 201);
  assert.equal(signed.state, 'pending');
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST',
    {name: 'Финансовые сведения', principals: ['role:admin']}), 201);
  await response(await f.request(f.admin, detail + '/security', 'PUT', {levelId: level.id}), 204);
  await fill.end();
  await waitFor(async()=> !(await f.db.pool.query('SELECT FROM workflow_approval_roster_fills WHERE id=$1',[round!.id])).rowCount);
  assert.equal((await f.db.pool.query(`SELECT FROM issue_history WHERE issue_id=$1 AND field='approvalPeople'`,[issue.id])).rowCount,0);
  await reconciliation.end();
  await waitFor(async () => (await f.db.pool.query(`SELECT 1 FROM workflow_approval_search
    WHERE issue_id=$1 AND cardinality(approver_ids)=0`, [issue.id])).rowCount === 1);
  const [current] = (await response<Rounds>(await f.request(f.admin, detail + '/approvals'), 200)).items;
  assert.deepEqual([current?.needsApprovers, current?.canManage, current?.approvals], [true, true, []]);
  assert.ok(current!.version > signed.version);
  assert.deepEqual(await approvalSearch(f, 'approvalStatus = pending AND approver IS EMPTY'), [issue.key]);
  const {rows: history} = await f.db.pool.query<{actor_id: string | null}>(
    "SELECT actor_id FROM issue_history WHERE issue_id=$1 AND field='approvalPeople'", [issue.id],
  );
  assert.deepEqual(history, [{actor_id: null}]);
  const historyActor = async () => {
    const visible = await response<{items: {field: string; actor: {name: string}}[]}>(
      await f.request(f.admin, detail + '/history'), 200,
    );
    return visible.items.find(entry => entry.field === 'approvalPeople')?.actor.name;
  };
  assert.equal(await historyActor(), 'Система');
  await f.db.pool.query("UPDATE users SET language='en' WHERE id=$1", [f.admin.id]);
  assert.equal(await historyActor(), 'System');
  await response(await f.request(f.admin, detail, 'PATCH', {statusId: done.id}), 409);
});

test('permission changes preserve the reconciliation cursor and revisit previously processed rounds', async t => {
  const f = await issueFixture(t);
  const {review} = await configure(f);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST',
    {title: 'Сверить доступ к обработанному согласованию', statusId: review.id}), 201);
  const pause = await f.db.pool.connect();
  await pause.query("SELECT pg_advisory_lock(hashtext('workflow.approval.reconciliation'))");
  try {
    const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST',
      {name: 'Ограниченный акт', principals: ['role:admin']}), 201);
    await f.db.pool.query(`INSERT INTO workflow_approval_reconciliations(id,actor_id,moves,state,cursor,processed)
      VALUES($1,$2,jsonb_build_array(jsonb_build_object('projectId',$1::uuid)),'running',$3,16)
      ON CONFLICT(id) DO UPDATE SET state='running',cursor=$3,step=0,processed=16`, [f.main.id, f.admin.id, issue.id]);
    await response(await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id}), 204);
    await waitFor(async () => !!(await f.db.pool.query(`SELECT 1 FROM outbox_consumers c WHERE c.consumer='workflow.approval.reconciliation'
      AND (c.writer_xid,c.position)>=(
        SELECT writer_xid,position FROM outbox_events WHERE type='permissions.changed' AND payload->>'projectId'=$1
        ORDER BY writer_xid DESC,position DESC LIMIT 1
      )`, [f.main.id])).rowCount);
    const {rows} = await f.db.pool.query<{cursor: string; processed: number}>(
      'SELECT cursor,processed FROM workflow_approval_reconciliations WHERE id=$1', [f.main.id],
    );
    assert.deepEqual(rows, [{cursor: issue.id, processed: 16}]);
  } finally {
    await pause.query("SELECT pg_advisory_unlock(hashtext('workflow.approval.reconciliation'))");
    pause.release();
  }
  await waitFor(async () => !!(await f.db.pool.query(`SELECT 1 FROM workflow_approval_search
    WHERE issue_id=$1 AND cardinality(approver_ids)=0`, [issue.id])).rowCount);
});

async function waitFor(check: () => Promise<boolean>) {
  const deadline = Date.now()+20_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail('Expected the approval event to reach its durable subscriber');
}

test('business workflow approval requires unanimous decisions and rejects bypass, duplicate and hidden requests', async t => {
  const f = await issueFixture(t);
  const {review, done} = await configure(f);
  const rules: string[] = [];
  for (const event of [required, completed]) {
    const body = event === required
      ? 'Согласование «{{approval.name}}» запрошено, согласующих: {{approval.addedApprovers.size}}.'
      : 'Согласование «{{approval.name}}» завершено: {{approval.decision}}.';
    const {rows: [rule]} = await f.db.pool.query<{id: string}>(`INSERT INTO automation_rules(name,actor_id,owner_id,
      project_id,project_ids,enabled,notify_on_error,trigger,steps)
      VALUES($1,$2,$2,$3,ARRAY[$3]::uuid[],true,false,$4,$5) RETURNING id`,
    [event, f.admin.id, f.main.id, JSON.stringify({kind:'events',events:[event]}),
      JSON.stringify([{kind:'comment',body}])]);
    rules.push(rule!.id);
  }
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email,verified_at) SELECT id,email,now() FROM users WHERE id=$1',
    [f.viewer.id]);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Закупка оборудования для логистического центра'}), 201);
  const url = '/issues/' + issue.key;
  const approvals = url + '/approvals';
  await response(await f.request(f.admin, url, 'PATCH', {statusId: review.id}), 200);
  const round = (await response<Rounds>(await f.request(f.member, approvals), 200)).items[0]!;
  assert.equal(round.state, 'pending');
  await waitFor(async () => (await f.db.pool.query(`SELECT 1 FROM notifications n
    JOIN notification_changes c ON c.notification_id=n.id
    WHERE n.user_id=$1 AND n.issue_id=$2 AND c.changes @> '[{"fields":["approvalRequested"]}]'`,
  [f.viewer.id, issue.id])).rowCount === 1);
  await waitFor(async () => (await f.db.pool.query(`SELECT 1 FROM mail_delivery
    WHERE user_id=$1 AND notice_template=$2 AND notice_reference=$3`, [f.viewer.id, required, round.id])).rowCount === 1);
  const notices = f.app.get(MailNotices);
  const viewer = {id:f.viewer.id,sysadmin:false,sessionId:'',language:'ru' as const};
  const mail = (await notices.render(required, round.id, viewer, f.db.pool))!;
  assert.match(mail.text, /Требуется ваше согласование/);
  assert.ok(mail.text.endsWith('/browse/' + issue.key));
  const projectPage = '/projects/' + f.main.id + '/approvals?view=mine';
  assert.equal((await response<Rounds>(await f.request(f.viewer, projectPage), 200)).items[0]?.id, round.id);
  assert.equal((await response<Rounds>(await f.request(f.admin, projectPage), 200)).items.length, 0);
  assert.deepEqual(await response(await f.request(f.outsider, approvals), 404),
    await response(await f.request(f.outsider, '/issues/SHIP-999999/approvals'), 404));
  await response(await f.request(f.admin, approvals + '/garbage/decision', 'POST', {decision: 'approve'}), 400);
  await response(await f.request(f.admin, url, 'PATCH', {statusId: done.id}), 409);
  const decide = approvals + '/' + round.id + '/decision';
  await response(await f.request(f.admin, decide, 'POST', {decision: 'approve'}), 403);
  const first = await response<Round>(await f.request(f.member, decide, 'POST', {decision: 'approve'}), 201);
  assert.equal(first.state, 'pending');
  await response(await f.request(f.member, decide, 'POST', {decision: 'approve'}), 409);
  const final = await response<Round>(await f.request(f.viewer, decide, 'POST', {decision: 'approve'}), 201);
  assert.equal(final.state, 'approved');
  assert.equal((await response<Issue>(await f.request(f.admin, url), 200)).statusId, done.id);
  const {rows} = await f.db.pool.query<{type: string}>(
    "SELECT type FROM outbox_events WHERE payload->>'approvalId'=$1 ORDER BY position", [round.id],
  );
  assert.deepEqual(rows.map(({type}) => type), [required, completed]);
  await waitFor(async () => (await f.db.pool.query(
    "SELECT 1 FROM automation_runs WHERE rule_id=ANY($1::uuid[]) AND issue_id=$2 AND status='success'", [rules, issue.id],
  )).rowCount === 2);
  const comments = await f.db.pool.query<{body: string}>('SELECT body FROM issue_comments WHERE issue_id=$1', [issue.id]);
  assert.deepEqual(new Set(comments.rows.map(item => item.body)), new Set([
    'Согласование «Согласующие закупки» запрошено, согласующих: 2.',
    'Согласование «Согласующие закупки» завершено: approved.',
  ]));
  assert.equal(await notices.render(required, round.id, viewer, f.db.pool), undefined);
});

test('decline wins immediately, re-entry starts a new round and a late vote stays rejected', async t => {
  const f = await issueFixture(t);
  const {review, returned} = await configure(f);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Пересмотреть регламент приёмки', statusId: review.id}), 201);
  const url = '/issues/' + issue.key;
  const approvals = url + '/approvals';
  const first = (await response<Rounds>(await f.request(f.viewer, approvals), 200)).items[0]!;
  const declined = await response<Round>(await f.request(f.member, approvals + '/' + first.id + '/decision', 'POST',
    {decision: 'decline'}), 201);
  assert.equal(declined.state, 'declined');
  assert.equal((await response<Issue>(await f.request(f.admin, url), 200)).statusId, returned.id);
  const keys = async (q: string) => (await response<{items: {key: string}[]}>(await f.request(f.admin,
    '/query/search?' + new URLSearchParams({q})), 200)).items.map(item => item.key);
  assert.deepEqual(await keys('approvalStatus = declined'), [issue.key]);
  await response(await f.request(f.admin, url, 'PATCH', {statusId: review.id}), 200);
  await response(await f.request(f.viewer, approvals + '/' + first.id + '/decision', 'POST', {decision: 'approve'}), 409);
  const {items} = await response<Rounds>(await f.request(f.viewer, approvals), 200);
  assert.equal(items.length, 2);
  assert.equal(items[0]?.state, 'pending');
  assert.equal(items[1]?.id, first.id);
  await response(await f.request(f.admin, approvals + '/' + items[0]!.id + '/people', 'PUT', {
    approverIds: [f.member.id], version: items[0]!.version,
  }), 200);
  assert.deepEqual(await keys('approvalStatus = declined'), []);
  assert.deepEqual(await keys(`approvalStatus = pending AND approver != "${f.viewer.id}" ORDER BY approver`), [issue.key]);
});

test('approval search upgrade retains the latest round and excludes removed approvers without losing activity history', async t => {
  type SearchRow = {round_id: string; state: string; approver_ids: string[]};
  let expected: SearchRow;
  const fixture = await createTestServer(async () => {
    const legacy = new Pool({connectionString: process.env.DATABASE_URL});
    try {
      const project = await seedPerfIssues(legacy, 'SIGNOFF', 2);
      const {rows: [active]} = await legacy.query<{id: string}>(`INSERT INTO users(email,name)
        VALUES('auditor@taskcup.test','Карина Новикова') RETURNING id`);
      const {rows} = await legacy.query<{id: string; latest: boolean}>(`
        INSERT INTO workflow_approval_rounds(project_id,issue_id,workflow_id,status_id,approved_status_id,
          declined_status_id,name,state,requested_at,completed_at,latest)
        SELECT i.project_id,i.id,(s.live->'workflows'->0->>'id')::uuid,i.status_id,
          (s.live->'statuses'->2->>'id')::uuid,(s.live->'statuses'->0->>'id')::uuid,
          'Согласование годового бюджета',r.state,now()-r.age,now()-r.age+interval '1 day',r.latest
        FROM issues i JOIN workflow_schemes s ON s.project_id=i.project_id
        CROSS JOIN (VALUES ('declined',interval '10 days',false),('approved',interval '5 days',true)) r(state,age,latest)
        WHERE i.project_id=$1 AND i.number=1 RETURNING id,latest`, [project.id]);
      const current = rows.find(round => round.latest)!;
      const previous = rows.find(round => !round.latest)!;
      await legacy.query(`INSERT INTO workflow_approval_people(round_id,user_id,removed_at) VALUES
        ($1,$4,NULL),($2,$4,now()-interval '4 days'),($2,$3,NULL)`,
      [previous.id, current.id, active!.id, project.ownerId]);
      expected = {round_id: current.id, state: 'approved', approver_ids: [active!.id]};
    } finally {
      await legacy.end();
    }
    return createApp();
  }, undefined, '3961');
  t.after(fixture.close);
  const {rows} = await fixture.db.pool.query<SearchRow>('SELECT round_id,state,approver_ids FROM workflow_approval_search');
  assert.deepEqual(rows, [expected!]);
  assert.equal((await fixture.db.pool.query('SELECT id FROM workflow_approval_rounds')).rowCount, 2);
  assert.equal((await fixture.db.pool.query('SELECT round_id FROM workflow_approval_people')).rowCount, 3);
});

test('existing tasks stay unchanged on publication and new approvals are available to TQL', async t => {
  const f = await issueFixture(t);
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const review = statuses.find(status => status.category === 'in_progress')!;
  const existing = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Существующая заявка на согласовании до публикации', statusId: review.id,
  }), 201);
  await configure(f);
  assert.equal((await response<Rounds>(await f.request(f.admin, '/issues/' + existing.key + '/approvals'), 200)).items.length, 0);

  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверить заявки после публикации', statusId: review.id, assigneeId: f.member.id,
  }), 201);
  const q = 'approvalStatus = pending AND approver = currentUser() ORDER BY approvalStatus ASC, approver ASC';
  const search = async () => response<{items: {key: string}[]}>(await f.request(f.member, '/query/search?' + new URLSearchParams({q})), 200);
  await waitFor(async()=> (await search()).items.some(item=>item.key===issue.key));
  assert.deepEqual((await search()).items.map(item => item.key), [issue.key]);
  const {secret} = await response<{secret: string}>(await f.request(f.member, '/profile/tokens', 'POST',
    {name: 'Проверка видимости согласований', scopes: ['read']}), 201);
  const projectPage = '/projects/' + f.main.id + '/approvals?view=pending';
  const bearerPage = () => fetch(f.base + projectPage, {headers: {authorization: 'Bearer ' + secret}});
  assert.equal((await response<Rounds>(await bearerPage(), 200)).items.length, 1);
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['assignee'] WHERE action='issue.edit'");
  await f.db.pool.query("UPDATE permission_extension_rules SET principals=ARRAY['assignee'] WHERE action='workflow.approval.vote'");
  const detail = '/issues/' + issue.key + '/approvals';
  const [assigned] = (await response<Rounds>(await f.request(f.member, detail), 200)).items;
  const [other] = (await response<Rounds>(await f.request(f.viewer, detail), 200)).items;
  assert.deepEqual([assigned?.canVote, assigned?.canManage], [true, true]);
  assert.deepEqual([other?.canVote, other?.canManage], [false, false]);
  const vote = detail + '/' + assigned?.id + '/decision';
  await response(await f.request(f.viewer, vote, 'POST', {decision: 'approve'}), 403);
  const signed = await response<Round>(await f.request(f.member, vote, 'POST', {decision: 'approve'}), 201);
  assert.deepEqual([signed.state, signed.canVote, signed.canManage], ['pending', false, true]);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST',
    {name: 'Проверка договоров', principals: ['role:admin']}), 201);
  await response(await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id}), 204);
  const hidden = await response<Rounds>(await f.request(f.member, projectPage), 200);
  assert.deepEqual(hidden.items, []);
  assert.deepEqual((await response<Rounds>(await bearerPage(), 200)).items, []);
  const hiddenSearch = await response<{items: unknown[]}>(await f.request(f.member, '/query/search?' + new URLSearchParams({q})), 200);
  assert.deepEqual(hiddenSearch.items, []);
});

test('updating a roster and recording a vote share one version and one final transition', async t => {
  const f = await issueFixture(t);
  const {review, returned} = await configure(f);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверить согласование при смене ответственного', statusId: review.id,
  }), 201);
  const route = '/issues/' + issue.key + '/approvals';
  const round = (await response<Rounds>(await f.request(f.member, route), 200)).items[0]!;
  const vote = (decision: string) => f.request(f.member, route + '/' + round.id + '/decision', 'POST', {decision});
  const update = (version: number, approverIds: string[]) =>
    f.request(f.admin, route + '/' + round.id + '/people', 'PUT', {version, approverIds});
  await response(await update(round.version, [f.outsider.id]), 404);
  const pending = await response<Round>(await vote('approve'), 201);
  assert.equal(pending.version, round.version+1);
  await response(await update(round.version, [f.viewer.id]), 409);
  const revised = await response<Round>(await update(pending.version, [f.viewer.id]), 200);
  assert.equal(revised.state, 'pending');
  await response(await vote('decline'), 403);
  const decide = () => f.request(f.viewer, route + '/' + round.id + '/decision', 'POST', {decision: 'decline'});
  const simultaneous = await Promise.all([decide(), decide()]);
  assert.deepEqual(simultaneous.map(item => item.status).sort(), [201,409]);
  assert.equal((await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200)).statusId, returned.id);
  const {rowCount} = await f.db.pool.query(`SELECT 1 FROM outbox_events
    WHERE type='workflow.approval.completed' AND payload->>'approvalId'=$1`, [round.id]);
  assert.equal(rowCount, 1);
});

test('bulk creation starts one approval per issue with a single outbox event', async t => {
  const f = await issueFixture(t);
  const {review} = await configure(f, true);
  const responseBody = await response<{items: Issue[]}>(await f.request(f.admin,
    '/projects/' + f.main.id + '/issue-ops/bulk-create', 'POST',
    {titles: ['Первая закупка для склада', 'Вторая закупка для склада']}), 201);
  assert.equal(responseBody.items.length, 2);
  const approvals: Record<string, string> = {};
  for (const issue of responseBody.items) {
    assert.equal(issue.statusId, review.id);
    const page = await response<Rounds>(await f.request(f.viewer, '/issues/' + issue.key + '/approvals'), 200);
    assert.equal(page.items[0]?.state, 'pending');
    approvals[issue.id] = page.items[0]!.id;
  }
  const {rows} = await f.db.pool.query<{id: string; type: string; payload: {approvals: unknown}}>(`
    SELECT id,type,payload FROM outbox_events WHERE writer_xid=(
      SELECT writer_xid FROM outbox_events WHERE type='issue-ops.bulk.created' AND payload->>'projectId'=$1
    )`, [f.main.id]);
  assert.deepEqual(rows.map(row => row.type), ['issue-ops.bulk.created']);
  assert.deepEqual(rows[0]?.payload.approvals, approvals);
  const projection = f.app.get(WebhookProjection);
  const first = responseBody.items[0]!;
  const viewer = {id: f.viewer.id, sysadmin: false, sessionId: ''};
  const outsider = {id: f.outsider.id, sysadmin: false, sessionId: ''};
  await f.db.transaction(async ({client}) => {
    const reference = await projection.reference(client, rows[0]!.id, f.main.id, first.id, required);
    assert.equal(reference.event_type, required);
    assert.deepEqual(reference.issue_ids, [first.id]);
    const visible = await projection.visibleObjects(client, viewer, reference);
    assert.deepEqual(visible.map(item => item.kind === 'issue' ? {id: item.id, approvals: item.approvals} : item), [
      {id: first.id, approvals: [{id: approvals[first.id], state: 'pending'}]},
    ]);
    assert.deepEqual(await projection.visibleObjects(client, outsider, reference), []);
  });
  await waitFor(async () => (await f.db.pool.query(`SELECT 1 FROM notifications n
    JOIN notification_changes c ON c.notification_id=n.id
    WHERE n.user_id=$1 AND n.issue_id=ANY($2::uuid[]) AND c.changes @> '[{"fields":["approvalRequested"]}]'`,
  [f.viewer.id, Object.keys(approvals)])).rowCount === 2);
});

test('bulk completion delivers captured approval requests only when notifications are enabled', async t => {
  const f = await issueFixture(t);
  await configure(f, true);
  await f.db.pool.query(`INSERT INTO mail_verified_addresses(user_id,email,verified_at)
    SELECT id,email,now() FROM users WHERE id=$1`, [f.viewer.id]);
  const create = async (notify: boolean, title: string) => {
    const {items} = await response<{items: {issue: Issue}[]}>(await f.request(f.admin, '/bulk/create', 'POST', {
      notify, items: [{projectId:f.main.id,fields:{title}}],
    }), 201);
    const issue = items[0]!.issue;
    const {items: [round]} = await response<Rounds>(await f.request(f.viewer, '/issues/' + issue.key + '/approvals'), 200);
    assert.equal(round?.state, 'pending');
    return {issueId:issue.id,approvalId:round!.id};
  };
  const muted = await create(false,'Подтвердить внутреннюю сверку поставки без рассылки');
  const notified = await create(true,'Согласовать договор перевозки для двух складов');
  const delivered = async ({issueId,approvalId}: typeof notified) => (await f.db.pool.query<{inApp:boolean; email:boolean}>(`
    SELECT EXISTS (SELECT FROM notifications n JOIN notification_changes c ON c.notification_id=n.id
      WHERE n.user_id=$1 AND n.issue_id=$2 AND c.changes @> '[{"fields":["approvalRequested"]}]') AS "inApp",
      EXISTS (SELECT FROM mail_delivery WHERE user_id=$1 AND notice_template=$3 AND notice_reference=$4) AS email`,
  [f.viewer.id,issueId,required,approvalId])).rows[0]!;
  await waitFor(async () => {
    const result = await delivered(notified);
    return result.inApp && result.email;
  });
  assert.deepEqual(await delivered(muted), {inApp:false,email:false});
});

test('T5 a blocked workflow publication retries beyond eight failures and emits its event once', async t => {
  const f = await issueFixture(t);
  const {review, route} = await configure(f);
  const first = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Согласовать оплату хранения', statusId: review.id,
  }), 201);
  const second = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Согласовать выдачу пропуска', statusId: review.id,
  }), 201);
  const publisher = f.app.get(ApprovalPublicationWorker);
  await publisher.onModuleDestroy();
  const published = await republish(f, route, live => {
    live.workflows[0]!.approvals![0]!.approverIds = [f.viewer.id];
  });
  const held = new Client({connectionString:f.db.pool.options.connectionString});
  await held.connect();
  let skipsRemaining = 4;
  const runBatch = async () => {
    const claimed = await transferBatch(publisher);
    if (skipsRemaining > 0) {
      assert.equal(claimed, false, 'the publication skips the locked project owner');
      if (--skipsRemaining === 0) {
        await held.query('ROLLBACK TO SAVEPOINT before_owner_lock');
        t.diagnostic('Four publication polls skipped the locked owner row');
      }
    }
    return claimed;
  };
  const due = () => f.db.pool.query('UPDATE workflow_approval_publications SET ready_at=now() WHERE id=$1', [f.main.id]);
  const progress = () => f.db.pool.query<{state: string; attempts: number; error_code: string; backing_off: boolean}>(
    'SELECT state,attempts,error_code,ready_at>now() AS backing_off FROM workflow_approval_publications WHERE id=$1', [f.main.id],
  ).then(({rows}) => rows[0]);
  try {
    await held.query('BEGIN');
    await held.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [first.id]);
    // Take the same owner row lock as the roster fill worker. Release it after
    // four polls while keeping the issue lock in place for the retry failures.
    await held.query('SAVEPOINT before_owner_lock');
    assert.equal((await held.query('SELECT actor_id FROM workflow_approval_publication_owners WHERE actor_id=$1 FOR UPDATE',
      [f.main.id])).rowCount, 1);
    // Advance only the retry schedule and count failures recorded by PostgreSQL.
    assert.ok(await until(async () => {
      await due();
      await runBatch();
      return ((await progress())?.attempts ?? 0) >= 9;
    }, 20_000, 25), 'the publication records nine failed attempts before the deadline');
    assert.deepEqual(await progress(), {state:'running', attempts:9, error_code:'APPROVAL_PUBLICATION_FAILED', backing_off:true});
    assert.equal(await runBatch(), false, 'do not retry again until the backoff expires');
    const warnings = f.app.get(DiagnosticTelemetry).recentLogs().filter(log => log.event === 'issue_transfer_retry' && log.jobId === f.main.id);
    assert.deepEqual(warnings.map(log => [log.attempts, log.errorCode, log.sqlState]), [
      [1,'APPROVAL_PUBLICATION_FAILED','55P03'], [8,'APPROVAL_PUBLICATION_FAILED','55P03'],
    ]);
  } finally {
    await held.query('ROLLBACK').finally(() => held.end());
  }

  await due();
  assert.equal(await until(runBatch), true);
  assert.equal(await until(runBatch), true);
  assert.equal(await runBatch(), false);
  assert.equal((await progress())?.state, 'completed');
  for (const issue of [first, second]) {
    const path = '/issues/' + issue.key + '/approvals';
    const {items} = await response<Rounds>(await f.request(f.viewer, path), 200);
    const current = items.find(round => round.state === 'pending')!;
    assert.deepEqual(current.approvals.map(person => person.id), [f.viewer.id]);
    await response(await f.request(f.viewer, path + '/' + current.id + '/decision', 'POST', {decision:'approve'}), 201);
  }
  const events = await f.db.pool.query(`SELECT 1 FROM outbox_events WHERE type='workflow.published'
    AND payload->>'projectId'=$1 AND (payload->>'version')::int=$2`, [f.main.id,published.version]);
  assert.equal(events.rowCount, 1);
});

test('permission reconciliation resumes after each automatic workflow outcome', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const {review, done} = await configure(f);
  const completedRounds: string[] = [];
  const issueIds: string[] = [];
  for (const title of ['Согласовать смену склада', 'Согласовать новый график отгрузки', 'Согласовать платёж']) {
    const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title,statusId:review.id}), 201);
    const path = '/issues/' + issue.key + '/approvals';
    const {items: [round]} = await response<Rounds>(await f.request(f.member, path), 200);
    const decision = await response<Round>(await f.request(f.member, path + '/' + round!.id + '/decision', 'POST',
      {decision:'approve'}), 201);
    assert.equal(decision.state, 'pending');
    issueIds.push(issue.id);
    completedRounds.push(round!.id);
  }
  await response(await f.request(f.admin, '/users/' + f.viewer.id, 'PATCH', {active:false}), 200);

  await waitFor(async () => (await f.db.pool.query('SELECT 1 FROM issues WHERE id=ANY($1::uuid[]) AND status_id=$2',
    [issueIds,done.id])).rowCount === issueIds.length);
  const {rows} = await f.db.pool.query<{id: string}>(`SELECT payload->>'approvalId' AS id FROM outbox_events WHERE type=$1
    AND payload->>'approvalId'=ANY($2::text[]) AND payload->>'state'='approved' ORDER BY id`, [completed,completedRounds]);
  assert.deepEqual(rows.map(({id}) => id), completedRounds.sort());
});
