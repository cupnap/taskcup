import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Client} from 'pg';
import type {Issue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {addGroup, configure, crowd, pending, reconciled, signIn, stored, until, vote, type Fixture} from './approval-common';

// A statement trigger that sleeps once, inside the transaction that runs the statement.
async function stallOnce(f: Fixture, name: string, table: string, event: string, seconds: number, minimumRows = 1) {
  const transition = event === 'INSERT' ? 'NEW TABLE AS touched' : 'OLD TABLE AS touched';
  await f.db.pool.query(`CREATE SEQUENCE ${name}`);
  await f.db.pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (SELECT count(*) FROM touched) >= ${minimumRows} THEN
        IF nextval('${name}')=1 THEN PERFORM pg_sleep(${seconds}); END IF;
      END IF;
      RETURN NULL;
    END $$`);
  await f.db.pool.query(`CREATE TRIGGER ${name} AFTER ${event} ON ${table} REFERENCING ${transition}
    FOR EACH STATEMENT EXECUTE FUNCTION ${name}()`);
  const sleeping = async () => !!(await f.db.pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
    AND wait_event='PgSleep' AND pid<>pg_backend_pid()`)).rowCount;
  return {sleeping, started: () => until(sleeping, 120_000, 20)};
}

// Each edit must commit while the stalled background transaction is still asleep.
async function editsDuringStall(stall: {sleeping(): Promise<boolean>}, edits: [string, () => Promise<Response>][]) {
  const outcome: Record<string, string> = {};
  for (const [label, edit] of edits) {
    const {status} = await edit();
    outcome[label] = status + (await stall.sleeping() ? ' during stall' : ' after stall');
  }
  return outcome;
}

// Longest wait of an exclusive permission change observed in pg_locks while `work` runs.
async function exclusiveWaits<T>(f: Fixture, work: () => Promise<T>) {
  const probe = new Client({connectionString: f.db.pool.options.connectionString ?? process.env.DATABASE_URL});
  await probe.connect();
  let running = true;
  let longest = 0;
  let waits = 0;
  const sampler = (async () => {
    while (running) {
      const {rows: [row]} = await probe.query<{ms: number | null}>(`SELECT max(extract(epoch FROM clock_timestamp()-l.waitstart)*1000)::int AS ms
        FROM pg_locks l JOIN pg_stat_activity a USING(pid)
        WHERE l.locktype='advisory' AND l.objid=740301 AND NOT l.granted AND l.mode='ExclusiveLock' AND a.datname=current_database()`);
      if (row?.ms !== null && row?.ms !== undefined) {
        waits++;
        longest = Math.max(longest, row.ms);
      }
      await delay(5);
    }
  })();
  try {
    return {value: await work(), stats: () => ({longest, waits})};
  } finally {
    running = false;
    await sampler;
    await probe.end();
  }
}

const nest = (f: Fixture, parent: string, child: string, method: 'PUT' | 'DELETE') =>
  f.request(f.admin, `/directory-sync/groups/${parent}/children/${child}`, method);
const member = (f: Fixture, group: string, user: string, method: 'PUT' | 'DELETE') =>
  f.request(f.admin, `/permissions/directory/groups/${group}/members/${user}`, method);

async function directory(f: Fixture) {
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const [first, second, third] = await crowd(f, 3, 'Бухгалтер');
  const parent = await addGroup(f, 'Бухгалтерия', [first!]);
  const child = await addGroup(f, 'Касса', [second!]);
  const nested = await addGroup(f, 'Временная касса', [third!]);
  assert.equal((await nest(f, parent, nested, 'PUT')).status, 204);
  return {parent, child, nested, newcomer: second!};
}

test('M1 group edits commit while a 5000-person approval notice fans out; each approver is notified once, a revoked one never',
  {timeout: 900_000}, async t => {
    const f = await issueFixture(t);
    const {pool} = f.db;
    const groups = await directory(f);
    const people = (await crowd(f, 5000, 'Кладовщик', 'viewer')).sort();
    const warehouse = await addGroup(f, 'Весь склад', people);
    const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [warehouse]}});
    const revoked = people[100]!;
    const stall = await stallOnce(f, 'test_fanout_stall', 'notification_changes', 'INSERT', 6, 100);
    const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Инвентаризация склада № 7', statusId: review.id}), 201);
    assert.equal(await stall.started(), true);
    const edits = await editsDuringStall(stall, [
      ['nesting PUT', () => nest(f, groups.parent, groups.child, 'PUT')],
      ['member PUT', () => member(f, groups.parent, groups.newcomer, 'PUT')],
      ['member DELETE', () => member(f, groups.parent, groups.newcomer, 'DELETE')],
      ['nesting DELETE', () => nest(f, groups.parent, groups.child, 'DELETE')],
      ['nested group DELETE', () => f.request(f.admin, `/permissions/directory/groups/${groups.nested}`, 'DELETE')],
      ['project access revoked', () => f.request(f.admin, `/projects/${f.main.id}/members/${revoked}`, 'DELETE')],
    ]);
    assert.deepEqual(edits, {
      'nesting PUT': '204 during stall', 'member PUT': '204 during stall', 'member DELETE': '204 during stall',
      'nesting DELETE': '204 during stall', 'nested group DELETE': '204 during stall', 'project access revoked': '204 during stall',
    });
    const notified = async () => (await pool.query<{people: number; notices: number; revoked: number}>(`
      SELECT count(DISTINCT c.user_id)::int AS people,count(*)::int AS notices,
        count(*) FILTER (WHERE c.user_id=$3)::int AS revoked
      FROM notification_changes c JOIN notifications n ON n.id=c.notification_id
      WHERE n.issue_id=$1 AND c.user_id=ANY($2::uuid[]) AND c.changes @> '[{"fields":["approvalRequested"]}]'`,
    [issue.id, people, revoked])).rows[0]!;
    assert.equal(await until(async () => (await notified()).people >= 4999, 180_000, 250), true);
    await delay(1000);
    assert.deepEqual(await notified(), {people: 4999, notices: 4999, revoked: 0});
    const {rows: [state]} = await pool.query<{unread: number}>('SELECT unread_count AS unread FROM notification_state WHERE user_id=$1', [people[0]]);
    assert.equal(state!.unread, 1);
  });

test('reconciliation of a 2000-person round does not hold the permission lock while it rewrites the roster', {timeout: 600_000}, async t => {
  const f = await issueFixture(t);
  const groups = await directory(f);
  const people = (await crowd(f, 2000, 'Контролёр', 'viewer')).sort();
  const warehouse = await addGroup(f, 'Контроль качества', people);
  const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [warehouse]}, requiredApprovals: 2});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Партия кабеля ВВГнг', statusId: review.id}), 201);
  const round = (await pending(f, issue.key))!;
  assert.equal(await until(async () => await stored(f, round.id) === 2000, 180_000), true);
  assert.equal(await reconciled(f), true);
  const stall = await stallOnce(f, 'test_reconciliation_stall', 'workflow_approval_people', 'UPDATE', 1.8);
  assert.equal((await member(f, warehouse, people[0]!, 'DELETE')).status, 204);
  assert.equal(await stall.started(), true);
  const edits = await editsDuringStall(stall, [['nesting PUT', () => nest(f, groups.parent, groups.child, 'PUT')]]);
  assert.deepEqual(edits, {'nesting PUT': '204 during stall'});
  assert.equal(await reconciled(f, 120_000), true);
  assert.equal(await stored(f, round.id), 1999);
});

test('publication of a 2000-person round does not hold the permission lock while it writes the roster', {timeout: 600_000}, async t => {
  const f = await issueFixture(t);
  const groups = await directory(f);
  const people = (await crowd(f, 2000, 'Ревизор', 'viewer')).sort();
  const warehouse = await addGroup(f, 'Ревизионная комиссия', people);
  const {review} = await configure(f, {approverIds: [f.member.id]});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Ревизия кассы за ноябрь', statusId: review.id}), 201);
  const stall = await stallOnce(f, 'test_publication_stall', 'workflow_approval_people', 'INSERT', 1.8, 100);
  await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [warehouse]}, requiredApprovals: 2});
  assert.equal(await stall.started(), true);
  const edits = await editsDuringStall(stall, [['nesting PUT', () => nest(f, groups.parent, groups.child, 'PUT')]]);
  assert.deepEqual(edits, {'nesting PUT': '204 during stall'});
  assert.equal(await until(async () => (await pending(f, issue.key))?.id !== undefined &&
    await stored(f, (await pending(f, issue.key))!.id) === 2000, 180_000), true);
});

test('votes on a 5000-person round do not make group edits wait for the permission lock', {timeout: 900_000}, async t => {
  const f = await issueFixture(t);
  const groups = await directory(f);
  const people = (await crowd(f, 5000, 'Кладовщик', 'viewer')).sort();
  const warehouse = await addGroup(f, 'Весь склад', people);
  const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [warehouse]}, requiredApprovals: 90});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Приёмка партии на 5000', statusId: review.id}), 201);
  const round = (await pending(f, issue.key))!;
  assert.equal(await until(async () => await stored(f, round.id) === 5000, 180_000), true);
  const sessions = await Promise.all(people.slice(0, 20).map(id => signIn(f, id)));
  const {value, stats} = await exclusiveWaits(f, async () => {
    const votes = Promise.all(sessions.map(who => vote(f, who, issue.key, round.id)));
    await delay(400);
    const first = await nest(f, groups.parent, groups.child, 'PUT');
    await delay(400);
    const second = await nest(f, groups.parent, groups.child, 'DELETE');
    return {votes: await votes, edits: [first.status, second.status]};
  });
  assert.deepEqual(value.edits, [204, 204]);
  assert.deepEqual(value.votes.filter(result => result.status !== 201), []);
  const {longest} = stats();
  assert.ok(longest < 1000, `an exclusive permission change waited ${longest} ms behind the votes`);
});

test('L1 an unrelated title edit during vote preparation does not fail the vote with a stale approval', {timeout: 600_000}, async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const people = (await crowd(f, 5000, 'Кладовщик', 'viewer')).sort();
  const warehouse = await addGroup(f, 'Весь склад', people);
  const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [warehouse]}, requiredApprovals: 3});
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Сверка остатков', statusId: review.id}), 201);
  const round = (await pending(f, issue.key))!;
  assert.equal(await until(async () => await stored(f, round.id) === 5000, 180_000), true);
  // An editor holds the work item row with a new title each time the vote reaches its row lock,
  // so every attempt prepared its roster before an unrelated change that commits while it waits.
  const editor = new Client({connectionString: pool.options.connectionString ?? process.env.DATABASE_URL});
  await editor.connect();
  const retitle = (edit: number) => editor.query('UPDATE issues SET title=$2 WHERE id=$1', [issue.id, 'Сверка остатков, правка ' + edit]);
  const blocked = async () => !!(await pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
    AND wait_event_type='Lock' AND query LIKE '%SELECT id FROM issues WHERE id=%FOR UPDATE'`)).rowCount;
  await editor.query('BEGIN');
  await retitle(1);
  let settled = false;
  const voting = vote(f, await signIn(f, people[0]!), issue.key, round.id).finally(() => { settled = true; });
  try {
    for (let edit = 2; edit <= 6 && await until(async () => settled || await blocked(), 60_000, 10) && !settled; edit++) {
      await editor.query('COMMIT');
      await editor.query('BEGIN');
      await retitle(edit);
    }
  } finally {
    await editor.query('COMMIT').catch(() => undefined);
    await editor.end();
  }
  assert.deepEqual(await voting, {status: 201, code: undefined, state: 'pending'});
});
