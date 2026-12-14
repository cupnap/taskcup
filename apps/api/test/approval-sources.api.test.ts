import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {CustomFieldDefinition, Issue, IssueOptions, WorkflowApprovalRound, WorkflowApprovalStep, WorkflowState} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';
import {pause, stored, until} from './approval-common';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function approvalSettings(f: Fixture) {
  const route = '/projects/' + f.main.id + '/workflow';
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const review = options.statuses.find(status => status.category === 'in_progress')!.id;
  const done = options.statuses.find(status => status.category === 'done')!.id;
  const todo = options.statuses.find(status => status.category === 'todo')!.id;
  const {version, live} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  function save(step: Partial<WorkflowApprovalStep>, actor = f.admin) {
    live.workflows[0]!.approvals = [{
      statusId: review, name: 'Согласовать заявку на поставку', approverIds: [],
      approvedStatusId: done, declinedStatusId: todo, ...step,
    }];
    return f.request(actor, route + '/draft', 'PUT', {version, scheme: live});
  }
  async function publish(step: Partial<WorkflowApprovalStep>) {
    const draft = await response<WorkflowState>(await save(step), 200);
    await response(await f.request(f.admin, route + '/publish', 'POST', {version: draft.version}), 200);
  }
  return {review, done, save, publish};
}

function field(f: Fixture, name: string, kind: 'user' | 'users' | 'groups' | 'text') {
  return f.request(f.admin, '/projects/' + f.main.id + '/custom-fields', 'POST', {name, kind})
    .then(result => response<CustomFieldDefinition>(result, 201));
}

async function current(f: Fixture, key: string) {
  const page = await response<{items: WorkflowApprovalRound[]}>(await f.request(f.admin, '/issues/' + key + '/approvals'), 200);
  return page.items[0]!;
}

async function addGroup(f: Fixture, name: string, people: string[]) {
  const {rows: [group]} = await f.db.pool.query<{id: string}>('INSERT INTO permission_groups(name) VALUES($1) RETURNING id', [name]);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) SELECT $1,id FROM unnest($2::uuid[]) id',
    [group!.id, people]);
  return group!.id;
}

test('a user field supplies the approval roster from the same edit, excludes reporters and uses a quorum', async t => {
  const f = await issueFixture(t);
  const reviewers = await field(f, 'Рецензенты закупок', 'users');
  const excluded = await field(f, 'Ответственный за исполнение', 'user');
  const settings = await approvalSettings(f);
  await settings.publish({
    source: {kind: 'field', fieldId: reviewers.id}, requiredApprovals: 1, exclude: ['authorId', excluded.id],
  });
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Согласовать закупку терминалов для складского комплекса',
  }), 201);
  const detail = '/issues/' + issue.key;
  await response(await f.request(f.admin, detail, 'PATCH', {
    statusId: settings.review, extensions: {customFields: {[reviewers.id]: [f.admin.id, f.member.id, f.viewer.id]}},
  }), 200);
  const round = await current(f, issue.key);
  assert.equal(round.requiredApprovals, 1);
  assert.deepEqual(new Set(round.approvals.map(({id}) => id)), new Set([f.member.id, f.viewer.id]));
  const path = detail + '/approvals/' + round.id;
  await rejected(await f.request(f.admin, path + '/decision', 'POST', {decision: 'approve'}), 403, 'FORBIDDEN');
  await response(await f.request(f.admin, path + '/people', 'PUT', {
    approverIds: [f.admin.id, f.member.id], version: round.version,
  }), 404);
  const decisions = await Promise.all([f.member, f.viewer].map(person => f.request(person, path + '/decision', 'POST', {decision: 'approve'})));
  assert.deepEqual(decisions.map(result => result.status).sort(), [201, 409]);
  assert.equal((await current(f, issue.key)).state, 'approved');
  assert.equal((await response<Issue>(await f.request(f.admin, detail), 200)).statusId, settings.done);
  assert.equal((await f.db.pool.query(`SELECT 1 FROM outbox_events WHERE type='workflow.approval.completed'
    AND payload->>'approvalId'=$1`, [round.id])).rowCount, 1);
});

test('the group picker field expands overlapping memberships and excludes the selected work item people', async t => {
  const f = await issueFixture(t);
  const groups = await field(f, 'Группы согласования', 'groups');
  const excluded = await field(f, 'Автор заключения', 'user');
  const units = await Promise.all([
    addGroup(f, 'Ревизоры закупок', [f.admin.id, f.member.id, f.outsider.id]),
    addGroup(f, 'Финансовый контроль', [f.member.id, f.viewer.id]),
  ]);
  const settings = await approvalSettings(f);
  await settings.publish({source: {kind: 'field', fieldId: groups.id}, exclude: ['authorId', excluded.id]});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Утвердить регламент взаиморасчётов', statusId: settings.review,
    extensions: {customFields: {[groups.id]: units, [excluded.id]: f.member.id}},
  }), 201);
  const round = await current(f, issue.key);
  assert.deepEqual(round.approvals.map(({id}) => id), [f.viewer.id]);
  assert.equal(round.requiredApprovals, null);
  const vote = '/issues/' + issue.key + '/approvals/' + round.id + '/decision';
  await response(await f.request(f.member, vote, 'POST', {decision: 'approve'}), 403);
  const hidden = await response(await f.request(f.outsider, vote, 'POST', {decision: 'approve'}), 404);
  assert.deepEqual(hidden, await response(await f.request(f.outsider,
    '/issues/SHIP-99999/approvals/' + round.id + '/decision', 'POST', {decision: 'approve'}), 404));
  await response(await f.request(f.viewer, vote, 'POST', {decision: 'approve'}), 201);
});

test('a designated approval group requires eligible people and workflow permissions protect its configuration', async t => {
  const f = await issueFixture(t);
  const text = await field(f, 'Комментарий склада', 'text');
  const groupId = await addGroup(f, 'Проверка накладных', [f.member.id, f.outsider.id]);
  const settings = await approvalSettings(f);
  const sources = '/projects/' + f.main.id + '/custom-fields/picker/groups';
  const groups = await response<{items: Array<{id: string; name: string}>}>(await f.request(f.admin, sources), 200);
  assert.ok(groups.items.some(group => group.id === groupId && group.name === 'Проверка накладных'));
  await response(await f.request(f.member, sources), 403);
  await response(await f.request(f.admin, sources + '?cursor=garbage'), 400);
  await rejected(await settings.save({source: {kind: 'field', fieldId: text.id}}), 400, 'WORKFLOW_APPROVAL_SOURCE');
  await rejected(await settings.save({source: {kind: 'groups', groupIds: [randomUUID()]}}), 400, 'WORKFLOW_APPROVAL_SOURCE');
  const step = {source: {kind: 'groups' as const, groupIds: [groupId]}, requiredApprovals: 2};
  await response(await settings.save(step, f.member), 403);
  await settings.publish(step);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Согласовать акт приёмки длинномерного груза', statusId: settings.review,
  }), 201);
  const round = await current(f, issue.key);
  assert.deepEqual(round.approvals.map(({id}) => id), [f.member.id]);
  assert.equal(round.needsApprovers, true);
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {statusId: settings.done}), 409);
  const path = '/issues/' + issue.key + '/approvals/' + round.id;
  await response(await f.request(f.admin, path + '/people', 'PUT', {
    approverIds: [f.member.id, f.viewer.id], version: round.version,
  }), 404);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)', [groupId, f.viewer.id]);
  const assigned = await response<WorkflowApprovalRound>(await f.request(f.admin, path + '/people', 'PUT', {
    approverIds: [f.member.id, f.viewer.id], version: round.version,
  }), 200);
  assert.equal(assigned.needsApprovers, false);
  const first = await response<WorkflowApprovalRound>(await f.request(f.member, path + '/decision', 'POST', {decision: 'approve'}), 201);
  assert.equal(first.state, 'pending');
  const second = await response<WorkflowApprovalRound>(await f.request(f.viewer, path + '/decision', 'POST', {decision: 'approve'}), 201);
  assert.equal(second.state, 'approved');
});

test('group votes use current membership and exclude the assignee from the quorum', async t => {
  const f = await issueFixture(t);
  const departed = await f.user('Пётр Сидоров');
  const stable = await f.user('Ирина Миронова');
  const arrived = await f.user('Мария Новикова');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await f.db.pool.query(`INSERT INTO project_members(project_id,user_id,role)
    SELECT $1,id,'viewer' FROM unnest($2::uuid[]) AS u(id)`, [f.main.id, [departed.id, stable.id, arrived.id]]);
  const groupId = await addGroup(f, 'Финансовый контроль договора', [f.member.id, f.viewer.id, departed.id, stable.id]);
  const settings = await approvalSettings(f);
  await settings.publish({source: {kind: 'groups', groupIds: [groupId]}, requiredApprovals: 3, exclude: ['assigneeId']});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Утвердить дополнительные расходы на складскую поставку', statusId: settings.review, assigneeId: f.member.id,
  }), 201);
  const round = await current(f, issue.key);
  assert.deepEqual(new Set(round.approvals.map(person => person.id)), new Set([f.viewer.id, departed.id, stable.id]));
  const path = '/issues/' + issue.key + '/approvals/' + round.id + '/decision';
  const vote = (person: typeof f.member) => f.request(person, path, 'POST', {decision: 'approve'});
  const members = '/permissions/directory/groups/' + groupId + '/members/';
  await rejected(await vote(f.member), 403, 'FORBIDDEN');
  assert.equal((await response<WorkflowApprovalRound>(await vote(f.viewer), 201)).state, 'pending');
  assert.equal((await response<WorkflowApprovalRound>(await vote(departed), 201)).state, 'pending');
  assert.equal((await f.request(f.admin, members + departed.id, 'DELETE')).status, 204);
  await rejected(await vote(departed), 403, 'FORBIDDEN');
  const short = await response<WorkflowApprovalRound>(await vote(stable), 201);
  assert.equal(short.state, 'pending');
  assert.equal(short.needsApprovers, true);
  assert.ok(!short.approvals.some(person => person.id === departed.id));
  assert.equal((await f.request(f.admin, members + arrived.id, 'PUT')).status, 204);
  const newcomerView = await response<{items: WorkflowApprovalRound[]}>(
    await f.request(arrived, '/issues/' + issue.key + '/approvals'), 200,
  );
  const signed = await response<WorkflowApprovalRound>(await vote(arrived), 201);
  assert.equal(newcomerView.items[0]?.canVote, true);
  assert.equal(signed.id, round.id);
  assert.equal(signed.state, 'approved');
  assert.deepEqual(new Set(signed.approvals.map(person => person.id)), new Set([f.viewer.id, stable.id, arrived.id]));
  assert.ok(signed.approvals.every(person => person.decision === 'approve'));
});

test('a group roster refresh preserves a manual removal and still admits a new member', async t => {
  const f = await issueFixture(t);
  const groupId = await addGroup(f, 'Договорная экспертиза', [f.member.id, f.viewer.id]);
  const settings = await approvalSettings(f);
  await settings.publish({source: {kind: 'groups', groupIds: [groupId]}, requiredApprovals: 2});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверить заключение о продлении договора', statusId: settings.review,
  }), 201);
  const round = await current(f, issue.key);
  const path = '/issues/' + issue.key + '/approvals/' + round.id;
  const edited = await response<WorkflowApprovalRound>(await f.request(f.admin, path + '/people', 'PUT', {
    version: round.version, approverIds: [f.member.id],
  }), 200);
  assert.equal(edited.needsApprovers, true);
  await rejected(await f.request(f.viewer, path + '/decision', 'POST', {decision: 'approve'}), 403, 'FORBIDDEN');
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)', [groupId, f.admin.id]);
  const signed = await response<WorkflowApprovalRound>(await f.request(f.admin, path + '/decision', 'POST', {decision: 'approve'}), 201);
  assert.equal(signed.state, 'pending');
  assert.deepEqual(new Set(signed.approvals.map(person => person.id)), new Set([f.admin.id, f.member.id]));
  const completed = await response<WorkflowApprovalRound>(await f.request(f.member, path + '/decision', 'POST', {decision: 'approve'}), 201);
  assert.equal(completed.state, 'approved');
});

test('a numeric group quorum requires approval from each selected group', async t => {
  const f = await issueFixture(t);
  const groups = await field(f, 'Подразделения для визирования', 'groups');
  const units = await Promise.all([
    addGroup(f, 'Ревизоры закупок', [f.admin.id, f.member.id]),
    addGroup(f, 'Финансовый контроль', [f.viewer.id]),
  ]);
  const settings = await approvalSettings(f);
  await settings.publish({source: {kind: 'field', fieldId: groups.id}, requiredApprovals: 1});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Согласовать закупку оборудования с финансами и закупками', statusId: settings.review,
    extensions: {customFields: {[groups.id]: units}},
  }), 201);
  const round = await current(f, issue.key);
  const detail = '/issues/' + issue.key;
  const vote = detail + '/approvals/' + round.id + '/decision';
  for (const person of [f.admin, f.member]) {
    const signed = await response<WorkflowApprovalRound>(await f.request(person, vote, 'POST', {decision: 'approve'}), 201);
    assert.equal(signed.state, 'pending');
    await response(await f.request(f.admin, detail, 'PATCH', {statusId: settings.done}), 409);
  }
  const signed = await response<WorkflowApprovalRound>(await f.request(f.viewer, vote, 'POST', {decision: 'approve'}), 201);
  assert.equal(signed.state, 'approved');
});

test('a published approval source custom field remains available to its workflow', async t => {
  const f = await issueFixture(t);
  const reviewers = await field(f, 'Эксперт по договору', 'user');
  const settings = await approvalSettings(f);
  await settings.publish({source: {kind: 'field', fieldId: reviewers.id}});
  const path = '/projects/' + f.main.id + '/custom-fields/' + reviewers.id;
  await rejected(await f.request(f.admin, path, 'PATCH', {kind: 'text'}), 409, 'CUSTOMFIELD_IN_USE');
  await rejected(await f.request(f.admin, path + '?confirm=true', 'DELETE'), 409, 'CUSTOMFIELD_IN_USE');
});

test('editing the source field during approval updates the roster without restarting the round', async t => {
  const f = await issueFixture(t);
  const reviewers = await field(f, 'Приёмочная комиссия', 'users');
  const settings = await approvalSettings(f);
  await settings.publish({source: {kind: 'field', fieldId: reviewers.id}});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверить комплект исполнительной документации', statusId: settings.review,
    extensions: {customFields: {[reviewers.id]: [f.member.id, f.viewer.id]}},
  }), 201);
  const round = await current(f, issue.key);
  const detail = '/issues/' + issue.key;
  const path = detail + '/approvals/' + round.id;
  await response(await f.request(f.member, path + '/decision', 'POST', {decision: 'approve'}), 201);
  await response(await f.request(f.admin, detail, 'PATCH', {
    extensions: {customFields: {[reviewers.id]: [f.admin.id, f.member.id]}},
  }), 200);
  const after = await current(f, issue.key);
  assert.equal(after.id, round.id);
  assert.equal(after.state, 'pending');
  assert.deepEqual(new Map(after.approvals.map(person => [person.id, person.decision])),
    new Map([[f.admin.id, null], [f.member.id, 'approve']]));
  await response(await f.request(f.viewer, path + '/decision', 'POST', {decision: 'decline'}), 403);
  await response(await f.request(f.admin, path + '/people', 'PUT', {
    version: round.version, approverIds: [f.viewer.id],
  }), 409);
  await response(await f.request(f.admin, path + '/decision', 'POST', {decision: 'approve'}), 201);
  assert.equal((await current(f, issue.key)).state, 'approved');

  const other = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Утвердить дополнение к акту приёмки', statusId: settings.review,
    extensions: {customFields: {[reviewers.id]: [f.member.id, f.viewer.id]}},
  }), 201);
  const open = await current(f, other.key);
  const otherDetail = '/issues/' + other.key;
  await response(await f.request(f.member, otherDetail + '/approvals/' + open.id + '/decision', 'POST', {decision: 'approve'}), 201);
  await response<Issue>(await f.request(f.admin, otherDetail, 'PATCH', {
    extensions: {customFields: {[reviewers.id]: [f.member.id]}},
  }), 200);
  assert.equal(await until(async()=>
    (await response<Issue>(await f.request(f.admin,otherDetail),200)).statusId===settings.done),true);
  assert.equal((await current(f, other.key)).state, 'approved');
  const {rows:[outcome]} = await f.db.pool.query<{actor_id:string}>(`
    SELECT actor_id FROM issue_history WHERE issue_id=$1 AND field='approvalStatus' AND new_value='"approved"'::jsonb`,[other.id]);
  assert.equal(outcome?.actor_id,f.admin.id,'the source editor still owns its resulting workflow transition');
});

test('T2 keeps group votes through 100 → 102 → 100; a voter who left and rejoined votes again', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const {rows: extra} = await f.db.pool.query<{id: string}>(`INSERT INTO users(name,email)
    SELECT 'Контролёр '||n,'roster-'||n||'@example.test' FROM generate_series(1,97) n RETURNING id`);
  const third = await f.user('Контролёр 100');
  const newcomers = [await f.user('Контролёр 101'), await f.user('Контролёр 102')];
  await f.db.pool.query(`INSERT INTO project_members(project_id,user_id,role)
    SELECT $1,id,'viewer' FROM unnest($2::uuid[]) id`, [f.main.id,[...extra,third,...newcomers].map(row => row.id)]);
  const groupId = await addGroup(f, 'Контроль поставок', [f.member.id, f.viewer.id, third.id, ...extra.map(row => row.id)]);
  const settings = await approvalSettings(f);
  await settings.publish({source: {kind: 'groups', groupIds: [groupId]}, requiredApprovals: 3});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Утвердить сезонный график поставок', statusId: settings.review,
  }), 201);
  const round = await current(f, issue.key);
  assert.equal(round.approvals.length, 100);
  const path = '/issues/' + issue.key + '/approvals/' + round.id;
  async function roster(key: string, value: WorkflowApprovalRound) {
    const people = [...value.approvals];
    let cursor = value.approvalsCursor;
    while (cursor) {
      const {items,nextCursor} = await response<{items:WorkflowApprovalRound['approvals'];nextCursor:string|null}>(
        await f.request(f.admin,'/issues/' + key + '/approvals/' + value.id + '/participants?' + new URLSearchParams({cursor})),200);
      people.push(...items);
      cursor = nextCursor;
    }
    return people;
  }
  const vote = (person: typeof f.member) => f.request(person, path + '/decision', 'POST', {decision: 'approve'});
  const membership = (person: typeof f.member, method: 'PUT' | 'DELETE') => f.request(f.admin,
    '/permissions/directory/groups/' + groupId + '/members/' + person.id, method).then(result => response(result, 204));
  assert.equal((await response<WorkflowApprovalRound>(await vote(f.member), 201)).state, 'pending');

  for (const person of newcomers) await membership(person, 'PUT');
  const enlarged = await current(f, issue.key);
  const enlargedPeople = await roster(issue.key,enlarged);
  assert.equal(new Set(enlargedPeople.map(person => person.id)).size,102,'the group retains all eligible members above 100');
  assert.equal(enlargedPeople.find(person => person.id === f.member.id)?.decision, 'approve');
  assert.equal((await response<WorkflowApprovalRound>(await vote(f.viewer), 201)).state, 'pending');
  const aboveLimit = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Согласовать альтернативного поставщика', statusId: settings.review,
  }), 201);
  const opened = await current(f, aboveLimit.key);
  assert.equal((await roster(aboveLimit.key,opened)).length,102);
  assert.equal(await until(async()=> (await f.db.pool.query(`SELECT 1 FROM workflow_approval_people
    WHERE round_id=$1 AND removed_at IS NULL`,[opened.id])).rowCount===102),true,'the fill stores the whole group');
  async function persisted(count: number) {
    for (let attempt = 0; attempt < 160; attempt++) {
      const row = (await f.db.pool.query<{count: number}>(`SELECT count(*)::int AS count
        FROM workflow_approval_people WHERE round_id=$1 AND removed_at IS NULL`, [round.id])).rows[0];
      if (row?.count === count) return;
      await delay(50);
    }
    assert.fail('Expected the reconciled roster to contain ' + count + ' approvers');
  }
  await persisted(102);
  const editable = await current(f, issue.key);
  await response(await f.request(f.admin, path + '/people', 'PUT', {
    version: editable.version, approverIds: (await roster(issue.key,editable)).map(person => person.id),
  }), 200);

  for (const person of newcomers) await membership(person, 'DELETE');
  await persisted(100);
  await membership(f.member, 'DELETE');
  await persisted(99);
  await response(await vote(f.member), 403);
  await membership(f.member, 'PUT');
  await persisted(100);
  const restored = await current(f, issue.key);
  assert.equal(restored.approvals.length, 100);
  // Leaving the group annulled the decision; it does not return with the member.
  assert.equal(restored.approvals.find(person => person.id === f.member.id)?.decision, null);
  assert.equal((await response<WorkflowApprovalRound>(await vote(third), 201)).state, 'pending');
  assert.equal((await response<WorkflowApprovalRound>(await vote(f.member), 201)).state, 'approved');
  assert.equal((await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200)).statusId, settings.done);
});

test('queued source edits preserve the last selection and its editor in approval history', async t => {
  const f = await issueFixture(t);
  const reviewers = await field(f,'Согласующие изменения договора','users');
  const settings = await approvalSettings(f);
  await settings.publish({source:{kind:'field',fieldId:reviewers.id}});
  const fields = (ids: string[]) => ({extensions:{customFields:{[reviewers.id]:ids}}});
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Дополнительное соглашение о поставках',statusId:settings.review,...fields([f.admin.id]),
  }),201);
  const round = await current(f,issue.key);
  assert.equal(await until(async()=>await stored(f,round.id)===1),true);
  const gate = await pause(f,'workflow.approval.roster.fill');
  await gate.hold();
  try {
    await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',fields([f.viewer.id])),200);
    await response(await f.request(f.member,'/issues/'+issue.key,'PATCH',fields([f.member.id,f.viewer.id])),200);
  } finally { await gate.end(); }
  assert.equal(await until(async()=>await stored(f,round.id)===2),true);
  assert.deepEqual((await current(f,issue.key)).approvals.map(person=>person.id).sort(),[f.member.id,f.viewer.id].sort());
  const {rows} = await f.db.pool.query(`SELECT actor_id FROM issue_history WHERE issue_id=$1 AND field='approvalPeople'`,[issue.id]);
  assert.deepEqual(rows,[{actor_id:f.member.id}]);
});
