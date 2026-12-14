import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {DeliveredEvent, Issue} from '@taskcup/shared';
import {AccessService, EventBus} from '../src/core';
import {DirectoryTransport} from '../src/modules/directory-sync/worker';
import {NotificationDelivery} from '../src/modules/notifications/delivery';
import {issueFixture, response} from './issues-fixture';
import {addGroup, configure, crowd, deferred, pause, pending, signIn, stored, until, vote, type Fixture} from './approval-common';

type Notice = Extract<DeliveredEvent,{type:'workflow.approval.required'}>;

async function requiredNotice(f: Fixture, roundId: string) {
  const {rows:[notice]} = await f.db.pool.query<Notice>(`SELECT id,type,payload FROM outbox_events
    WHERE type='workflow.approval.required' AND payload->>'approvalId'=$1 ORDER BY position LIMIT 1`, [roundId]);
  assert.ok(notice);
  return notice;
}

async function createRound(f: Fixture, size: number, waitForRoster = true) {
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const people = (await crowd(f, size, 'Ревизор', 'viewer')).sort();
  const group = await addGroup(f, 'Приёмочная комиссия', people);
  const {review} = await configure(f, {approverIds:[], source:{kind:'groups',groupIds:[group]}, requiredApprovals:2});
  const delivery = f.app.get(NotificationDelivery);
  delivery.onModuleDestroy();
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Приёмка кабеля — склад № 12',statusId:review.id}),201);
  const round = (await pending(f, issue.key))!;
  if (waitForRoster) assert.equal(await until(async()=>await stored(f,round.id)===size,90_000),true);
  const notice = await requiredNotice(f,round.id);
  const received = async () => (await f.db.pool.query<{user_id:string;n:number}>(`SELECT user_id,count(*)::int AS n
    FROM notification_changes WHERE event_id=$1 GROUP BY user_id ORDER BY user_id`,[notice.id])).rows;
  return {people,group,delivery,issue,round,notice,received};
}

test('removal from a source group before delivery must suppress its notice while reconciliation is queued', {timeout:180_000}, async t => {
  const f = await issueFixture(t);
  const gate = await pause(f,'workflow.approval.reconciliation');
  await gate.hold();
  try {
    const {people,group,delivery,issue,round,notice,received} = await createRound(f,4);
    const [departed,revoked,stillApprover] = people;
    const membership = await f.request(f.admin,`/permissions/directory/groups/${group}/members/${departed}`,'DELETE');
    const project = await f.request(f.admin,`/projects/${f.main.id}/members/${revoked}`,'DELETE');
    assert.equal(membership.status,204);
    assert.equal(project.status,204);
    const user = await signIn(f,departed!);
    assert.equal((await f.request(user,'/issues/'+issue.key)).status,200);
    assert.equal((await vote(f,user,issue.key,round.id)).status,403);
    await delivery.deliver(notice);
    const found = (await received()).map(x=>x.user_id);
    t.diagnostic(JSON.stringify({excludedReceived:found.includes(departed!),hiddenReceived:found.includes(revoked!),
      eligibleReceived:found.includes(stillApprover!),recipients:found.length}));
    assert.deepEqual(found,people.slice(2));
  } finally { await gate.end(); }
});

test('notice fanout resumes after an aborted second portion and deduplicates replay', {timeout:240_000}, async t => {
  const f = await issueFixture(t);
  const {people,delivery,notice,received} = await createRound(f,1002);
  let checks = 0;
  const signal = {throwIfAborted() {
    if (++checks === 4) throw Error('abort after writing the second portion');
  }};
  await assert.rejects(delivery.deliver(notice,signal),/abort after writing the second portion/);
  const first = await received();
  t.diagnostic('Recipients committed before retry: ' + first.length);
  assert.deepEqual(first,people.slice(0,500).map(user_id=>({user_id,n:1})));
  const {rows:[progress]} = await f.db.pool.query<{after_user:string}>('SELECT after_user FROM notification_fanouts WHERE event_id=$1',[notice.id]);
  assert.equal(progress?.after_user,people[499]);
  const restarted = new NotificationDelivery(f.db,f.app.get(EventBus),f.app.get(AccessService));
  await restarted.deliver(notice);
  await restarted.deliver(notice);
  const end = await received();
  const remains = await f.db.pool.query('SELECT FROM notification_fanouts WHERE event_id=$1',[notice.id]);
  t.diagnostic(JSON.stringify({finalRecipients:end.length,duplicateRecipients:end.filter(x=>x.n!==1).length,progressRows:remains.rowCount}));
  assert.deepEqual(end,people.map(user_id=>({user_id,n:1})));
  assert.equal(remains.rowCount,0);
});

test('an approval notice deferred before roster fill resumes with the original event receipt', {timeout:180_000}, async t => {
  const f = await issueFixture(t);
  const gate = await pause(f,'workflow.approval.roster.fill');
  await gate.hold();
  try {
    const {round,people,delivery,notice,received} = await createRound(f,4,false);
    await delivery.deliver(notice);
    assert.deepEqual(await received(),[]);
    const {pool} = f.db;
    const receipt = () => pool.query('SELECT FROM notification_events WHERE id=$1',[notice.id]);
    assert.equal((await receipt()).rowCount,0,'a deferred event has yet to claim its delivery receipt');
    await gate.go();
    type Ready = Extract<DeliveredEvent,{type:'workflow.approval.reconciled'}>;
    async function ready() {
      const {rows:[event]} = await pool.query<Ready>(`SELECT id,type,payload FROM outbox_events
        WHERE type='workflow.approval.reconciled' AND payload->>'readyRoundId'=$1`,[round.id]);
      return event;
    }
    assert.equal(await until(async()=>!!await ready(),90_000),true);
    const anchor = (await ready())!;
    await delivery.deliver(anchor);
    await delivery.deliver(anchor);
    await delivery.deliver(notice);
    assert.deepEqual(await received(),people.map(user_id=>({user_id,n:1})));
    assert.equal((await receipt()).rowCount,1);
  } finally {
    await gate.end();
  }
});

test('LDAP removal during an approval notice recipient read suppresses delivery before reconciliation', {timeout:180_000}, async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const directory = f.app.get(DirectoryTransport);
  const users = [
    {externalId:'ledger-31',email:'ledger31@corp.test',name:'Ревизор Белова',active:true},
    {externalId:'ledger-92',email:'ledger92@corp.test',name:'Ревизор Малышев',active:true},
  ];
  let members = users.map(user => ({type:'User' as const,externalId:user.externalId}));
  directory.read = async () => ({users,groups:[{externalId:'warehouse',name:'Приёмка склада',members}]});
  await pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const source = await response<{id:string}>(await f.request(f.admin,'/directory-sync/sources','POST',{
    provider:'ldap', name:'Складской каталог', enabled:true, intervalMinutes:1440, maxDeactivationPercent:100, secret:'local-fixture',
    config:{url:'ldaps://directory-fixture:9636',baseDn:'dc=example,dc=test',bindDn:'cn=taskcup,dc=example,dc=test',mode:'read-only'},
  }),201);
  const sync = async () => {
    const run = await response<{id:string}>(await f.request(f.admin,`/directory-sync/sources/${source.id}/sync`,'POST'),202);
    assert.equal(await until(async()=>!!(await pool.query(
      "SELECT FROM directory_sync_runs WHERE id=$1 AND status='succeeded'",[run.id])).rowCount,20_000,20),true);
  };
  await sync();
  const {rows:[group]} = await pool.query<{group_id:string}>(
    'SELECT group_id FROM directory_sync_groups WHERE source_id=$1',[source.id]);
  assert.ok(group);
  const {rows:accounts} = await pool.query<{user_id:string}>(
    'SELECT user_id FROM directory_sync_users WHERE source_id=$1 ORDER BY external_id',[source.id]);
  const [departed,retained] = accounts.map(account => account.user_id);
  assert.ok(departed && retained);
  for (const userId of [departed,retained])
    await response(await f.request(f.admin,`/projects/${f.main.id}/members`,'POST',{userId,role:'viewer'}),201);
  const {review} = await configure(f,{approverIds:[],source:{kind:'groups',groupIds:[group.group_id]}});
  const delivery = f.app.get(NotificationDelivery);
  delivery.onModuleDestroy();
  const gate = await pause(f,'workflow.approval.reconciliation');
  await gate.hold();
  t.after(()=>gate.end());
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверка складской ведомости',statusId:review.id}),201);
  const round = (await pending(f,issue.key))!;
  assert.equal(await until(async()=>await stored(f,round.id)===2,90_000),true);
  const notice = await requiredNotice(f,round.id);
  const providerEntered = deferred();
  const providerResume = deferred();
  f.app.get(DirectoryTransport).read = async () => {
    providerEntered.resolve();
    await providerResume.promise;
    return {users,groups:[{externalId:'warehouse',name:'Приёмка склада',members}]};
  };
  const synchronizing = sync();
  await Promise.race([providerEntered.promise,synchronizing]);
  const access = f.app.get(AccessService);
  const read = access.readersOfIssues.bind(access);
  const continueDelivery = deferred();
  let intercepted = false;
  let readCount = 0;
  access.readersOfIssues = async (...args) => {
    const visible = await read(...args);
    if (args[2]===undefined && visible.get(issue.id)?.has(retained)) {
      readCount++;
      if (!intercepted && visible.get(issue.id)?.has(departed)) {
        intercepted = true;
        await continueDelivery.promise;
      }
    }
    return visible;
  };
  const sending = delivery.deliver(notice).then(()=>null,(error:unknown)=>error);
  try {
    assert.equal(await until(async()=>intercepted,5_000,20),true);
    members = members.slice(1);
    providerResume.resolve();
    await synchronizing;
    assert.equal(await stored(f,round.id),2,'the reconciliation worker still has its original roster');
    const viewer = await signIn(f,departed);
    await pool.query(`UPDATE sessions s SET directory_source_id=d.id,directory_revision=d.revision
      FROM directory_sync_sources d WHERE d.id=$1 AND s.user_id=$2`,[source.id,departed]);
    assert.equal((await f.request(viewer,'/issues/'+issue.key)).status,200);
  } finally {
    providerResume.resolve();
    continueDelivery.resolve();
    try { assert.equal(await sending,null); } finally { access.readersOfIssues = read; }
  }
  const {rows:delivered} = await pool.query<{user_id:string}>(
    'SELECT user_id FROM notification_changes WHERE event_id=$1',[notice.id]);
  assert.deepEqual(delivered,[{user_id:retained}]);
  assert.equal(readCount,2,'delivery discards and retries the read taken before the LDAP update');
});
