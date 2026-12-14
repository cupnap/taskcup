import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {addGroup, checker, configure, crowd, pause, pending, reconciled, signIn, stored, until, vote, type Fixture} from './approval-common';

// Windows between a vote and reconciliation.
type Round = {id: string; state: string; version: number; approverLimitExceeded?: boolean; needsApprovers?: boolean;
  approvals: {id: string; decision: string | null}[]};

async function setup(f: Fixture, size: number, required = 2) {
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const people = (await crowd(f, size, 'Приёмщик', 'viewer')).sort();
  const group = await addGroup(f, 'Комиссия приёмки', people);
  const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [group]}, requiredApprovals: required});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Акт приёмки оборудования', statusId: review.id}), 201);
  const round = (await pending(f, issue.key))!;
  await until(async () => await stored(f, round.id) === size, 180_000);
  const [newcomer] = await crowd(f, 1, 'Новый приёмщик', 'viewer');
  return {people, group, review, issue, round, newcomer: newcomer!};
}

async function card(f: Fixture, key: string, actor = f.admin) {
  const res = await f.request(actor, '/issues/' + key + '/approvals');
  if (res.status !== 200) return {status: res.status};
  const {items} = await res.json() as {items: Round[]};
  return {status: 200, round: items[0]};
}

async function row(f: Fixture, roundId: string, userId: string) {
  const {rows: [r]} = await f.db.pool.query<{decision: string | null; removed: boolean}>(
    'SELECT decision,removed_at IS NOT NULL AS removed FROM workflow_approval_people WHERE round_id=$1 AND user_id=$2', [roundId, userId]);
  return r ?? null;
}

const member = (f: Fixture, group: string, user: string, method: 'PUT' | 'DELETE') =>
  f.request(f.admin, `/permissions/directory/groups/${group}/members/${user}`, method).then(r => r.status);

test('newcomer votes, loses project access before reconciliation', {timeout: 300_000}, async t => {
  const f = await issueFixture(t);
  const c = checker('W1');
  const {people: [m1, m2], group, issue, round, newcomer} = await setup(f, 3);
  const gate = await pause(f, 'workflow.approval.reconciliation');
  await gate.hold();
  try {
    c.see('join', await member(f, group, newcomer, 'PUT'), 204);
    const n = await signIn(f, newcomer);
    c.see('newcomer vote', await vote(f, n, issue.key, round.id), {status: 201, state: 'pending'});
    c.see('stored as pending addition', await row(f, round.id, newcomer), {decision: 'approve', removed: true});
    c.see('revoke', (await f.request(f.admin, `/projects/${f.main.id}/members/${newcomer}`, 'DELETE')).status, 204);
    const one = await vote(f, await signIn(f, m1!), issue.key, round.id);
    c.see('m1 vote keeps round pending (newcomer vote void)', one, {status: 201, state: 'pending'});
    const view = await card(f, issue.key);
    c.see('card lists no newcomer', view.round?.approvals.some(p => p.id === newcomer), false);
  } finally { await gate.go(); await gate.end(); }
  c.see('reconciled', await reconciled(f), true);
  const after = await card(f, issue.key);
  c.see('after reconciliation pending', after.round?.state, 'pending');
  c.see('newcomer absent', after.round?.approvals.some(p => p.id === newcomer), false);
  c.see('newcomer row', await row(f, round.id, newcomer), {decision: 'approve', removed: true});
  c.see('m2 closes', await vote(f, await signIn(f, m2!), issue.key, round.id), {status: 201, state: 'approved'});
  assert.deepEqual(c.failures, []);
});

test('newcomer votes, is removed from the group before reconciliation', {timeout: 300_000}, async t => {
  const f = await issueFixture(t);
  const c = checker('W2');
  const {people: [m1, m2], group, issue, round, newcomer} = await setup(f, 3);
  const gate = await pause(f, 'workflow.approval.reconciliation');
  await gate.hold();
  try {
    c.see('join', await member(f, group, newcomer, 'PUT'), 204);
    const n = await signIn(f, newcomer);
    c.see('newcomer vote', await vote(f, n, issue.key, round.id), {status: 201, state: 'pending'});
    c.see('leave', await member(f, group, newcomer, 'DELETE'), 204);
    c.see('newcomer second vote', (await vote(f, n, issue.key, round.id)).status, 403);
    c.see('m1 vote keeps round pending', await vote(f, await signIn(f, m1!), issue.key, round.id), {status: 201, state: 'pending'});
  } finally { await gate.go(); await gate.end(); }
  c.see('reconciled', await reconciled(f), true);
  c.see('after reconciliation pending', (await card(f, issue.key)).round?.state, 'pending');
  c.see('departure annulled the newcomer vote', await row(f, round.id, newcomer), {decision: null, removed: true});
  c.see('rejoin before m2', await member(f, group, newcomer, 'PUT'), 204);
  c.see('reconciled 2', await reconciled(f), true);
  const back = await card(f, issue.key);
  c.see('rejoined newcomer has no vote', await row(f, round.id, newcomer), {decision: null, removed: false});
  c.see('state after rejoin', back.round?.state, 'pending');
  c.see('m2 vote closes with m1', await vote(f, await signIn(f, m2!), issue.key, round.id), {status: 201, state: 'approved'});
  assert.deepEqual(c.failures, []);
});

test('stored member votes, then leaves the group before reconciliation', {timeout: 300_000}, async t => {
  const f = await issueFixture(t);
  const c = checker('W3');
  const {people: [m1, m2, m3], group, issue, round} = await setup(f, 3);
  c.see('m1 vote', await vote(f, await signIn(f, m1!), issue.key, round.id), {status: 201, state: 'pending'});
  const gate = await pause(f, 'workflow.approval.reconciliation');
  await gate.hold();
  try {
    c.see('m1 leaves', await member(f, group, m1!, 'DELETE'), 204);
    c.see('m2 vote keeps pending (m1 void)', await vote(f, await signIn(f, m2!), issue.key, round.id), {status: 201, state: 'pending'});
    const view = await card(f, issue.key);
    c.see('card without m1', view.round?.approvals.some(p => p.id === m1), false);
  } finally { await gate.go(); await gate.end(); }
  c.see('reconciled', await reconciled(f), true);
  c.see('after reconciliation pending', (await card(f, issue.key)).round?.state, 'pending');
  c.see('m3 closes', await vote(f, await signIn(f, m3!), issue.key, round.id), {status: 201, state: 'approved'});
  assert.deepEqual(c.failures, []);
});

test('newcomer votes, round is parked over the limit before reconciliation, then recovers', {timeout: 900_000}, async t => {
  const f = await issueFixture(t);
  const c = checker('W4');
  const {people, group, issue, round, newcomer} = await setup(f, 4999);
  const [extra] = await crowd(f, 1, 'Лишний приёмщик', 'viewer');
  const gate = await pause(f, 'workflow.approval.reconciliation');
  await gate.hold();
  try {
    c.see('join to 5000', await member(f, group, newcomer, 'PUT'), 204);
    c.see('newcomer vote', await vote(f, await signIn(f, newcomer), issue.key, round.id), {status: 201, state: 'pending'});
    c.see('grow to 5001', await member(f, group, extra!, 'PUT'), 204);
    const late = await vote(f, await signIn(f, people[0]!), issue.key, round.id);
    c.see('vote over limit refused', [late.status, late.code], [409, 'APPROVAL_TOO_MANY_PEOPLE']);
  } finally { await gate.go(); await gate.end(); }
  c.see('reconciled', await reconciled(f, 180_000), true);
  const parked = await card(f, issue.key);
  c.see('parked', parked.round?.approverLimitExceeded, true);
  c.see('shrink to 5000', await member(f, group, extra!, 'DELETE'), 204);
  c.see('reconciled 2', await reconciled(f, 180_000), true);
  const back = await card(f, issue.key);
  c.see('recovered', back.round?.approverLimitExceeded ?? false, false);
  c.see('newcomer vote kept', await row(f, round.id, newcomer), {decision: 'approve', removed: false});
  c.see('stored 5000', await stored(f, round.id), 5000);
  c.see('second vote closes', await vote(f, await signIn(f, people[1]!), issue.key, round.id), {status: 201, state: 'approved'});
  assert.deepEqual(c.failures, []);
});

test('stored member votes, the work item is hidden from them before reconciliation', {timeout: 300_000}, async t => {
  const f = await issueFixture(t);
  const c = checker('W5');
  const {people: [m1, m2, m3], issue, round} = await setup(f, 3);
  c.see('m3 vote', await vote(f, await signIn(f, m3!), issue.key, round.id), {status: 201, state: 'pending'});
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST',
    {name: 'Комиссия без третьего', principals: ['role:admin', 'user:' + m1, 'user:' + m2]}), 201);
  const gate = await pause(f, 'workflow.approval.reconciliation');
  await gate.hold();
  try {
    c.see('hide', (await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id})).status, 204);
    const m3s = await signIn(f, m3!);
    c.see('m3 card hidden', (await card(f, issue.key, m3s)).status, 404);
    c.see('m1 vote keeps pending (m3 void)', await vote(f, await signIn(f, m1!), issue.key, round.id), {status: 201, state: 'pending'});
  } finally { await gate.go(); await gate.end(); }
  c.see('reconciled', await reconciled(f), true);
  c.see('after reconciliation pending', (await card(f, issue.key)).round?.state, 'pending');
  c.see('m2 closes', await vote(f, await signIn(f, m2!), issue.key, round.id), {status: 201, state: 'approved'});
  assert.deepEqual(c.failures, []);
});

test('double votes and a concurrent threshold before reconciliation', {timeout: 300_000}, async t => {
  const f = await issueFixture(t);
  const c = checker('W6');
  const {people: [m1, m2], group, issue, round, newcomer} = await setup(f, 3, 3);
  const gate = await pause(f, 'workflow.approval.reconciliation');
  let declined = false;
  await gate.hold();
  try {
    c.see('join', await member(f, group, newcomer, 'PUT'), 204);
    const n = await signIn(f, newcomer);
    const twice = (await Promise.all([vote(f, n, issue.key, round.id), vote(f, n, issue.key, round.id)])).map(r => r.status).sort();
    c.see('newcomer double', twice, [201, 409]);
    const s1 = await signIn(f, m1!);
    const double = await Promise.all([vote(f, s1, issue.key, round.id, 'approve'), vote(f, s1, issue.key, round.id, 'decline')]);
    c.see('member double approve/decline', double.map(r => r.status).sort(), [201, 409]);
    // Either decision may win the race; a decline ends the round at once.
    declined = double[1]!.status === 201;
    c.see('round after the double vote', (await card(f, issue.key)).round?.state, declined ? 'declined' : 'pending');
    const s2 = await signIn(f, m2!);
    const last = await vote(f, s2, issue.key, round.id);
    c.see('third approval', last, declined ? {status: 409, code: 'APPROVAL_STALE'} : {status: 201, state: 'approved'});
  } finally { await gate.go(); await gate.end(); }
  c.see('reconciled', await reconciled(f), true);
  const end = await card(f, issue.key);
  c.see('final state', end.round?.state, declined ? 'declined' : 'approved');
  const {rows} = await f.db.pool.query<{n: number}>(`SELECT count(*)::int AS n FROM workflow_approval_people
    WHERE round_id=$1 AND decision IS NOT NULL AND removed_at IS NULL`, [round.id]);
  c.see('active decisions in final audience', rows[0]!.n, declined ? 2 : 3);
  assert.deepEqual(c.failures, []);
});

test('decline by a member who just lost access must not decide', {timeout: 300_000}, async t => {
  const f = await issueFixture(t);
  const c = checker('W7');
  const {people: [m1, m2], issue, round} = await setup(f, 3);
  const gate = await pause(f, 'workflow.approval.reconciliation');
  await gate.hold();
  try {
    c.see('revoke m1', (await f.request(f.admin, `/projects/${f.main.id}/members/${m1}`, 'DELETE')).status, 204);
    const declined = await vote(f, await signIn(f, m1!), issue.key, round.id, 'decline');
    c.note('revoked m1 decline', declined);
    c.see('revoked decline is refused', declined.status === 403 || declined.status === 404, true);
    c.see('round pending', (await card(f, issue.key)).round?.state, 'pending');
    c.see('m2 approve pending', await vote(f, await signIn(f, m2!), issue.key, round.id), {status: 201, state: 'pending'});
  } finally { await gate.go(); await gate.end(); }
  c.see('reconciled', await reconciled(f), true);
  c.see('pending after', (await card(f, issue.key)).round?.state, 'pending');
  assert.deepEqual(c.failures, []);
});

test('L3 leaving the source group annuls a vote: it does not return with the member', {timeout: 300_000}, async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const [first, second, third] = (await crowd(f, 3, 'Приёмщик', 'viewer')).sort();
  const commission = await addGroup(f, 'Комиссия приёмки', [first!, second!, third!]);
  const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [commission]}, requiredApprovals: 2});
  const fill = await pause(f,'workflow.approval.roster.fill');
  await fill.hold();
  t.after(()=>fill.end());
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Акт приёмки оборудования', statusId: review.id}), 201);
  const round = (await pending(f, issue.key))!;
  const decision = async (user: string) => (await f.db.pool.query<{decision: string | null}>(
    'SELECT decision FROM workflow_approval_people WHERE round_id=$1 AND user_id=$2', [round.id, user])).rows[0]?.decision ?? null;
  assert.deepEqual(await vote(f, await signIn(f, first!), issue.key, round.id), {status: 201, code: undefined, state: 'pending'});
  assert.equal(await member(f, commission, first!, 'DELETE'), 204);
  assert.equal(await reconciled(f), true);
  assert.equal(await decision(first!), null);
  assert.equal(await member(f, commission, first!, 'PUT'), 204);
  assert.equal(await reconciled(f), true);
  assert.equal((await pending(f, issue.key))?.state, 'pending');
  assert.equal(await decision(first!), null);
  assert.deepEqual(await vote(f, await signIn(f, second!), issue.key, round.id), {status: 201, code: undefined, state: 'pending'});
  assert.deepEqual(await vote(f, await signIn(f, first!), issue.key, round.id), {status: 201, code: undefined, state: 'approved'});
});

test('L3 a member who only lost project access keeps the vote for the return', {timeout: 300_000}, async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const [first, second, third] = (await crowd(f, 3, 'Приёмщик', 'viewer')).sort();
  const commission = await addGroup(f, 'Комиссия приёмки', [first!, second!, third!]);
  const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [commission]}, requiredApprovals: 2});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Акт списания инструмента', statusId: review.id}), 201);
  const round = (await pending(f, issue.key))!;
  assert.deepEqual(await vote(f, await signIn(f, first!), issue.key, round.id), {status: 201, code: undefined, state: 'pending'});
  assert.equal((await f.request(f.admin, `/projects/${f.main.id}/members/${first}`, 'DELETE')).status, 204);
  assert.equal(await reconciled(f), true);
  const {rows: [kept]} = await f.db.pool.query<{decision: string | null}>(
    'SELECT decision FROM workflow_approval_people WHERE round_id=$1 AND user_id=$2', [round.id, first]);
  assert.equal(kept?.decision, 'approve');
  await response(await f.request(f.admin, `/projects/${f.main.id}/members`, 'POST', {userId: first, role: 'viewer'}), 201);
  assert.equal(await reconciled(f), true);
  assert.deepEqual(await vote(f, await signIn(f, second!), issue.key, round.id), {status: 201, code: undefined, state: 'approved'});
});
