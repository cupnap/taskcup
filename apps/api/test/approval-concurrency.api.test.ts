import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {addGroup, checker, configure, crowd, pending, signIn, stored, timed, until, vote, type Fixture} from './approval-common';

// Concurrency checks on large group rounds.
async function snapshot(f: Fixture, roundId: string, issueId: string) {
  const {rows: [row]} = await f.db.pool.query(`SELECT
    (SELECT count(*)::int FROM workflow_approval_people WHERE round_id=$1 AND removed_at IS NULL) AS active,
    (SELECT count(*)::int FROM workflow_approval_people WHERE round_id=$1 AND removed_at IS NOT NULL) AS removed,
    (SELECT count(*)::int FROM workflow_approval_people WHERE round_id=$1 AND decision IS NOT NULL) AS decided,
    (SELECT cardinality(approver_ids) FROM workflow_approval_search WHERE round_id=$1) AS projected,
    (SELECT count(*)::int FROM issue_history WHERE issue_id=$2 AND field='approvalPeople') AS history`, [roundId, issueId]);
  return row as {active: number; removed: number; decided: number; projected: number; history: number};
}

async function burst(f: Fixture, voters: string[], key: string, round: string, decisions?: string[]) {
  const sessions = await Promise.all(voters.map(id => signIn(f, id)));
  const out = await Promise.all(sessions.map((who, index) => timed(() => vote(f, who, key, round, decisions?.[index] ?? 'approve'))));
  return out.map(([result, ms]) => ({...result, ms}));
}

const tally = (results: {status: number; code?: string; state?: string}[]) => {
  const counts: Record<string, number> = {};
  for (const r of results) counts[r.status + (r.code ? ' ' + r.code : '') + (r.state ? ' ' + r.state : '')] = (counts[r.status + (r.code ? ' ' + r.code : '') + (r.state ? ' ' + r.state : '')] ?? 0) + 1;
  return counts;
};

for (const size of [2000, 5000]) test(`20 simultaneous votes on a ${size}-person round`, {timeout: 900_000}, async t => {
  const f = await issueFixture(t);
  const c = checker('A' + size);
  const people = (await crowd(f, size, 'Кладовщик', 'viewer')).sort();
  const group = await addGroup(f, 'Весь склад ' + size, people);
  const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [group]}, requiredApprovals: 90});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка партии на ' + size, statusId: review.id}), 201);
  const round = (await pending(f, issue.key))!;
  c.see('roster filled', await until(async () => await stored(f, round.id) === size, 180_000), true);
  const initial = await snapshot(f, round.id, issue.id);
  c.note('initial', initial);
  const all: {status: number; ms: number}[] = [];
  for (let b = 0; b < 4; b++) {
    const results = await burst(f, people.slice(b * 20, b * 20 + 20), issue.key, round.id);
    all.push(...results);
    c.note(`burst ${b + 1} codes`, tally(results));
    c.note(`burst ${b + 1} max ms`, Math.max(...results.map(r => r.ms)));
    c.see(`burst ${b + 1} all 201 pending`, results.every(r => r.status === 201 && r.state === 'pending'), true);
  }
  const mid = await snapshot(f, round.id, issue.id);
  c.see('roster untouched after 80 votes', {active: mid.active, removed: mid.removed, projected: mid.projected, history: mid.history},
    {active: initial.active, removed: initial.removed, projected: initial.projected, history: initial.history});
  c.see('80 decisions stored', mid.decided, 80);
  const crossing = await burst(f, people.slice(80, 100), issue.key, round.id);
  all.push(...crossing);
  c.note('threshold burst codes', tally(crossing));
  c.see('threshold: exactly 10 accepted', crossing.filter(r => r.status === 201).length, 10);
  c.see('threshold: one approved', crossing.filter(r => r.state === 'approved').length, 1);
  c.see('threshold: rest 409 APPROVAL_STALE', crossing.filter(r => r.status === 409 && r.code === 'APPROVAL_STALE').length, 10);
  const closed = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200);
  c.see('issue moved', closed.statusId !== review.id, true);
  const end = await snapshot(f, round.id, issue.id);
  c.note('final', end);
  c.see('90 decisions', end.decided, 90);

  const issue2 = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Отказ в приёмке ' + size, statusId: review.id}), 201);
  const round2 = (await pending(f, issue2.key))!;
  c.see('roster 2 filled', await until(async () => await stored(f, round2.id) === size, 180_000), true);
  const decisions = Array.from({length: 20}, (_, i) => i === 7 ? 'decline' : 'approve');
  const mixed = await burst(f, people.slice(200, 220), issue2.key, round2.id, decisions);
  all.push(...mixed);
  c.note('decline burst codes', tally(mixed));
  c.see('decline: one declined', mixed.filter(r => r.state === 'declined').length, 1);
  c.see('decline: others 201 pending or 409 stale', mixed.every(r => (r.status === 201 && (r.state === 'pending' || r.state === 'declined'))
    || (r.status === 409 && r.code === 'APPROVAL_STALE')), true);
  c.see('no 5xx at all', all.filter(r => r.status >= 500).length, 0);
  c.note('max ms overall', Math.max(...all.map(r => r.ms)));
  assert.deepEqual(c.failures, []);
});

test('20 simultaneous votes on a 5000-person round while group membership churns', {timeout: 900_000}, async t => {
  const f = await issueFixture(t);
  const c = checker('D5000');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const people = (await crowd(f, 4995, 'Кладовщик', 'viewer')).sort();
  const spare = await crowd(f, 5, 'Сменщик', 'viewer');
  const group = await addGroup(f, 'Весь склад', people);
  const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [group]}, requiredApprovals: 100});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка под ротацию смен', statusId: review.id}), 201);
  const round = (await pending(f, issue.key))!;
  c.see('roster filled', await until(async () => await stored(f, round.id) === 4995, 180_000), true);
  const memberCodes: Record<string, number> = {};
  let churn = true;
  const churner = (async () => {
    let i = 0;
    while (churn) {
      const who = spare[i % spare.length]!;
      const method = Math.floor(i / spare.length) % 2 === 0 ? 'PUT' : 'DELETE';
      const [res, ms] = await timed(() => f.request(f.admin, `/permissions/directory/groups/${group}/members/${who}`, method));
      const key = method + ' ' + res.status + (ms > 3000 ? ' slow' : '');
      memberCodes[key] = (memberCodes[key] ?? 0) + 1;
      i++;
      await delay(150);
    }
  })();
  const codes: Record<string, number[]> = {};
  try {
    for (let b = 0; b < 5; b++) {
      const sessions = await Promise.all(people.slice(b * 20, b * 20 + 20).map(id => signIn(f, id)));
      for (const [out, ms] of await Promise.all(sessions.map(who => timed(() => vote(f, who, issue.key, round.id)))))
        (codes[out.status + ' ' + (out.code ?? out.state)] ??= []).push(ms);
      await delay(500);
    }
  } finally {
    churn = false;
    await churner;
  }
  c.note('vote codes [count,max ms]', Object.fromEntries(Object.entries(codes).map(([k, v]) => [k, [v.length, Math.max(...v)]])));
  c.note('membership codes', memberCodes);
  c.see('no 5xx votes', Object.keys(codes).filter(k => k.startsWith('5')), []);
  c.see('no 5xx membership', Object.keys(memberCodes).filter(k => / 5\d\d/.test(k)), []);
  const {rows: [d]} = await f.db.pool.query<{n: number}>('SELECT count(*)::int AS n FROM workflow_approval_people WHERE round_id=$1 AND decision IS NOT NULL', [round.id]);
  c.see('decisions equal accepted votes', d!.n, Object.entries(codes).filter(([k]) => k.startsWith('201')).reduce((s, [, v]) => s + v.length, 0));
  assert.deepEqual(c.failures, []);
});

test('admin edits elsewhere while a 5000-person approval notice fans out', {timeout: 900_000}, async t => {
  const f = await issueFixture(t);
  const c = checker('E');
  const {pool} = f.db;
  await pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const people = await crowd(f, 5000, 'Кладовщик', 'viewer');
  const group = await addGroup(f, 'Весь склад', people);
  const helpers = await crowd(f, 2, 'Бухгалтер');
  const parent = await addGroup(f, 'Бухгалтерия', [helpers[0]!]);
  const child = await addGroup(f, 'Касса', [helpers[1]!]);
  const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [group]}});
  const out: Record<string, number[]> = {};
  for (let run = 1; run <= 4; run++) {
    const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Сверка склада № ' + run, statusId: review.id}), 201);
    // Edits arrive once the first portion of the notice has committed and the rest is under way.
    const started = await until(async () => (await pool.query(
      'SELECT 1 FROM notifications WHERE issue_id=$1 LIMIT 1', [issue.id])).rowCount === 1, 60_000, 10);
    c.see(`run ${run} fan-out seen`, started, true);
    const method = run % 2 ? 'PUT' : 'DELETE';
    const nest = timed(() => f.request(f.admin, `/directory-sync/groups/${parent}/children/${child}`, method));
    await delay(30);
    const member = timed(() => f.request(f.admin, `/permissions/directory/groups/${parent}/members/${helpers[1]}`, method));
    for (const [label, [res, ms]] of [['nesting ' + method, await nest], ['member ' + method, await member]] as const)
      (out[label + ' ' + res.status] ??= []).push(ms);
    c.note(`run ${run} issue`, issue.key);
    await until(async () => (await pool.query(`SELECT count(*)::int AS n FROM notifications WHERE issue_id=$1`, [issue.id])).rows[0].n >= 5000, 120_000, 500);
    c.see(`run ${run} one notice per approver`, (await pool.query<{n: number}>(`SELECT count(*)::int AS n FROM notification_changes c
      JOIN notifications n ON n.id=c.notification_id WHERE n.issue_id=$1 AND c.user_id=ANY($2::uuid[])
      AND c.changes @> '[{"fields":["approvalRequested"]}]'`, [issue.id, people])).rows[0]!.n, 5000);
  }
  c.note('admin edit codes [ms]', out);
  c.see('no 5xx', Object.keys(out).filter(k => / 5\d\d$/.test(k)), []);
  assert.deepEqual(c.failures, []);
});

test('admin edits elsewhere while three 5000-person approval notices fan out', {timeout: 900_000}, async t => {
  const f = await issueFixture(t);
  const c = checker('F');
  const {pool} = f.db;
  await pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const people = await crowd(f, 5000, 'Кладовщик', 'viewer');
  const group = await addGroup(f, 'Весь склад', people);
  const helpers = await crowd(f, 2, 'Бухгалтер');
  const parent = await addGroup(f, 'Бухгалтерия', [helpers[0]!]);
  const child = await addGroup(f, 'Касса', [helpers[1]!]);
  const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [group]}});
  const out: Record<string, number[]> = {};
  for (let run = 1; run <= 4; run++) {
    const issues = await Promise.all([1, 2, 3].map(async n => response<Issue>(await f.request(f.admin, f.list, 'POST',
      {title: 'Сверка склада № ' + run + '.' + n, statusId: review.id}), 201)));
    const issue = issues[0]!;
    // Edits arrive once the first portion of the notice has committed and the rest is under way.
    const started = await until(async () => (await pool.query(
      'SELECT 1 FROM notifications WHERE issue_id=$1 LIMIT 1', [issue.id])).rowCount === 1, 60_000, 10);
    c.see(`run ${run} fan-out seen`, started, true);
    const method = run % 2 ? 'PUT' : 'DELETE';
    const nest = timed(() => f.request(f.admin, `/directory-sync/groups/${parent}/children/${child}`, method));
    await delay(30);
    const member = timed(() => f.request(f.admin, `/permissions/directory/groups/${parent}/members/${helpers[1]}`, method));
    for (const [label, [res, ms]] of [['nesting ' + method, await nest], ['member ' + method, await member]] as const)
      (out[label + ' ' + res.status] ??= []).push(ms);
    c.note(`run ${run} issue`, issue.key);
    await until(async () => (await pool.query(`SELECT count(*)::int AS n FROM notifications WHERE issue_id=ANY($1::uuid[])`,
      [issues.map(item => item.id)])).rows[0].n >= 15000, 180_000, 500);
    c.see(`run ${run} one notice per approver and work item`, (await pool.query<{n: number}>(`SELECT count(*)::int AS n
      FROM notification_changes c JOIN notifications n ON n.id=c.notification_id
      WHERE n.issue_id=ANY($1::uuid[]) AND c.user_id=ANY($2::uuid[])
      AND c.changes @> '[{"fields":["approvalRequested"]}]'`, [issues.map(item => item.id), people])).rows[0]!.n, 15000);
  }
  c.note('admin edit codes [ms]', out);
  c.see('no 5xx', Object.keys(out).filter(k => / 5\d\d$/.test(k)), []);
  assert.deepEqual(c.failures, []);
});
