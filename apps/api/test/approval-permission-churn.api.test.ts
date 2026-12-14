import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue} from '@taskcup/shared';
import {AccessService, type Transaction} from '../src/core';
import {AutomationEvents} from '../src/modules/automation/triggers';
import {AutomationWorker} from '../src/modules/automation/worker';
import {issueFixture, response} from './issues-fixture';
import {addGroup, configure, crowd, deferred, pause, signIn, stored, tql, until, vote, type Fixture} from './approval-common';

function churn(f: Fixture, interval: number, groupId: string, otherProject: string, approver: string) {
  const access = f.app.get(AccessService);
  const stop = new AbortController();
  let tick = deferred();
  let count = 0;
  const running = (async () => {
    while (!stop.signal.aborted) {
      await f.db.transaction(async ({client}) => {
        await access.lockPermissionChanges(client);
        // Model SSO group mapping for someone outside the round, including
        // an unchanged login. The same voter also changes role elsewhere.
        if (count % 4 === 3) await client.query(`
          UPDATE project_members SET role=CASE WHEN role='viewer' THEN 'member' ELSE 'viewer' END
          WHERE project_id=$1 AND user_id=$2`, [otherProject, approver]);
        else if (count % 4 === 2) await client.query(
          'DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2', [groupId, f.viewer.id]);
        else await client.query(
          'INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [groupId, f.viewer.id]);
      });
      const committed = tick;
      tick = deferred();
      count++;
      committed.resolve();
      await delay(interval, undefined, {signal: stop.signal}).catch(error => {
        if (!stop.signal.aborted) throw error;
      });
    }
  })().finally(() => tick.resolve());
  return {
    next: () => tick.promise,
    count: () => count,
    async end() { stop.abort(); await running; },
  };
}

test('unrelated permission changes every 1000 ms and 100 ms do not retry votes or starve roster fill and notices',
  {timeout: 300_000}, async t => {
    const f = await issueFixture(t);
    const {pool} = f.db;
    await pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
    const people = (await crowd(f, 5000, 'Кладовщик', 'viewer')).sort();
    const group = await addGroup(f, 'Весь склад', people);
    const visitors = await addGroup(f, 'Стажёры другого отдела', []);
    const other = await f.project('SUP');
    await pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [other.id, people[0]]);
    const {review} = await configure(f, {approverIds: [], source: {kind: 'groups', groupIds: [group]}, requiredApprovals: 100});
    await pool.query(`INSERT INTO automation_rules(name,actor_id,owner_id,project_id,project_ids,enabled,notify_on_error,trigger,steps)
      VALUES('Приёмка склада',$1,$1,$2,ARRAY[$2]::uuid[],true,false,$3,$4)`, [f.admin.id, f.main.id,
      JSON.stringify({kind:'events',events:['workflow.approval.required']}),
      JSON.stringify([{kind:'comment',body:'Согласующих: {{approval.addedApprovers.size}}.'}])]);
    const create = (title: string) => f.request(f.admin, f.list, 'POST', {title, statusId: review.id})
      .then(res => response<Issue>(res, 201));
    const roundId = async (issue: Issue) => (await pool.query<{id: string}>(
      'SELECT id FROM workflow_approval_rounds WHERE issue_id=$1', [issue.id])).rows[0]!.id;
    const ready = async (id: string) => !!(await pool.query(
      'SELECT FROM workflow_approval_rounds WHERE id=$1 AND roster_building IS FALSE', [id])).rowCount && await stored(f, id) === 5000;
    const accepted = await create('Сверка склада перед инвентаризацией');
    const acceptedRound = await roundId(accepted);
    assert.ok(await until(() => ready(acceptedRound), 60_000, 20));
    const voters = await Promise.all(people.slice(0, 10).map(id => signIn(f, id)));
    const access = f.app.get(AccessService);
    const read = access.readersOfIssues.bind(access);
    const automation = f.app.get(AutomationEvents);
    const approvalValues = automation.approvalValues.bind(automation);
    for (const [index, interval] of [1000, 100].entries()) await t.test(`permission changes every ${interval} ms`, async t => {
      const gate = await pause(f, 'workflow.approval.roster.fill');
      const attempts = {vote: 0, fill: 0, automation: 0, automationClaims: 0};
      await gate.hold();
      const load = churn(f, interval, visitors, other.id, people[0]!);
      let openingIssueId: string | undefined;
      const transaction = f.db.transaction.bind(f.db);
      f.db.transaction = <T>(work: (tx: Transaction) => Promise<T>) => transaction(async tx => {
        const query = tx.client.query;
        tx.client.query = new Proxy(query, {
          async apply(target, receiver, args) {
            const result = await Reflect.apply(target, receiver, args);
            if (typeof args[0] === 'string' && args[0].includes('FROM automation_runs') &&
              /\bFOR UPDATE (?:OF \w+ )?SKIP LOCKED\b/.test(args[0]) && openingIssueId &&
              result.rows[0]?.issueId === openingIssueId)
              attempts.automationClaims++;
            return result;
          },
        });
        try {
          return await work(tx);
        } finally {
          tx.client.query = query;
        }
      });
      try {
        const opening = await create('Приёмка новой партии ' + interval);
        openingIssueId = opening.id;
        const openingRound = await roundId(opening);
        access.readersOfIssues = async (...args) => {
          const result = await read(...args);
          const target = args[2] === 'workflow.approval.vote' && args[0].find(scope => scope.userIds.includes(people[0]!));
          if (target && (target.issueId === accepted.id || target.issueId === opening.id)) {
            attempts[target.issueId === accepted.id ? 'vote' : 'fill']++;
            // Make a commit across every candidate read deterministic, even on a quiet worker.
            await load.next();
          }
          return result;
        };
        automation.approvalValues = async (...args) => {
          const value = await approvalValues(...args);
          if (args[2] === opening.id && value) {
            attempts.automation++;
            await load.next();
          }
          return value;
        };
        await gate.go();
        const results = [];
        for (const actor of voters.slice(index * 5, index * 5 + 5)) results.push(await vote(f, actor, accepted.key, acceptedRound));
        const filled = await until(() => ready(openingRound), 20_000, 50);
        const delivered = async () => (await pool.query<{count: number}>(`
          SELECT count(*)::int AS count FROM notification_changes c JOIN notifications n ON n.id=c.notification_id
          WHERE n.issue_id=$1 AND c.changes @> '[{"fields":["approvalRequested"]}]'`, [opening.id])).rows[0]!.count;
        const notices = filled && await until(async () => await delivered() === 5000, 20_000, 50);
        const automated = filled && await until(async () => (await pool.query(
          "SELECT FROM issue_comments WHERE issue_id=$1 AND body='Согласующих: 5000.'", [opening.id])).rowCount === 1, 20_000, 50);
        const result = {statuses: results.map(r => r.status), attempts, filled, notices, automated};
        t.diagnostic(JSON.stringify({commits: load.count(), ...result}));
        assert.deepEqual(result, {statuses: [201, 201, 201, 201, 201],
          attempts: {vote: 5, fill: 1, automation: 1, automationClaims: 1}, filled: true, notices: true, automated: true});
        assert.ok((await tql(f, voters[0]!, 'approver = currentUser()')).includes(opening.key));
      } finally {
        f.db.transaction = transaction;
        access.readersOfIssues = read;
        automation.approvalValues = approvalValues;
        await gate.end();
        await load.end();
      }
    });
  });

test('a locked approval job leaves the next mixed-queue job runnable in ready order',async t => {
  const f = await issueFixture(t);
  const worker = f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Согласовать график отгрузок'}),201);
  const {pool} = f.db;
  const {rows:[rule]} = await pool.query<{id:string}>(`INSERT INTO automation_rules
    (name,actor_id,owner_id,project_id,project_ids,enabled,notify_on_error,trigger,steps)
    VALUES('График отгрузок',$1,$1,$2,ARRAY[$2]::uuid[],false,false,'{}','[]') RETURNING id`,[f.admin.id,f.main.id]);
  await pool.query(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,issue_id,context,ready_at)
    SELECT $1,1,source,$2,$3,jsonb_build_object('event',event),now()+delta FROM (VALUES
      ('locked','workflow.approval.required',interval '-3 seconds'),
      ('ordinary','issue.created',interval '-2 seconds'),
      ('later','workflow.approval.required',interval '-1 second')
    ) jobs(source,event,delta)`,[rule!.id,f.main.id,issue.id]);
  const states = () => pool.query('SELECT source,status FROM automation_runs WHERE rule_id=$1 ORDER BY ready_at,id',[rule!.id])
    .then(({rows}) => rows.map(row => [row.source,row.status]));
  const otherWorker = await pool.connect();
  try {
    await otherWorker.query('BEGIN');
    await otherWorker.query("SELECT FROM automation_runs WHERE rule_id=$1 AND source='locked' FOR UPDATE",[rule!.id]);
    assert.equal(await worker.tick(),true);
    assert.deepEqual(await states(),[['locked','queued'],['ordinary','skipped'],['later','queued']]);
  } finally {
    await otherWorker.query('ROLLBACK');
    otherWorker.release();
  }
  assert.equal(await worker.tick(),true);
  assert.deepEqual(await states(),[['locked','skipped'],['ordinary','skipped'],['later','queued']]);
  assert.equal(await worker.tick(),true);
  assert.equal(await worker.tick(),false);
});
