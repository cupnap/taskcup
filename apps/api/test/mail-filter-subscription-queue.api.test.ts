import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {AccessService} from '../src/core';
import {SavedFilters} from '../src/modules/query/saved';
import {FilterSubscriptionWorker} from '../src/modules/query/subscription-worker';
import {readMailbox} from './fixtures/greenmail';
import {eventually,mailFixture} from './fixtures/mail-test';
import {response,type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;
type Subscription = {id:string;version:number};
const schedule = {kind:'cron',timeZone:'Europe/Athens',expression:'0 0 12 1 JAN ? 2090'};
const groupGrant = '/permissions/directory/global-grants/permission-directory.subscriptions.manage';
const personal = {kind:'personal'};

async function verify(f:Fixture,...users:IssueTestUser[]) {
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=ANY($1)',
    [users.map(({id})=>id)]);
}

async function group(f:Fixture,...members:IssueTestUser[]) {
  const {rows:[entry]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_groups(name) VALUES ('Диспетчеры склада «Север»') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) SELECT $1,unnest($2::uuid[])',
    [entry!.id,members.map(({id})=>id)]);
  return entry!.id;
}

async function subscribe(f:Fixture,owner:IssueTestUser,name:string,recipient:object = personal,q='project = SHIP ORDER BY key ASC') {
  const filter = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name,q,share:{kind:'all'},
  }),201);
  const list = '/query/filters/'+filter.id+'/subscriptions';
  const subscription = await response<Subscription>(await f.request(owner,list,'POST',{recipient,schedule,onlyWhenResults:false}),201);
  const url = list+'/'+subscription.id;
  const run = async () => (await response<{runId:string}>(await f.request(owner,url+'/run','POST',
    {version:subscription.version}),202)).runId;
  return {...subscription,url,run};
}

async function jobStates(f:Fixture,runId:string) {
  const {rows} = await f.db.pool.query<{state:string}>(`SELECT state FROM mail_delivery
    WHERE notice_template='query.filter-subscription' AND notice_reference=$1 ORDER BY state,id`,[runId]);
  return rows.map(({state})=>state);
}

async function expectJobs(f:Fixture, runId:string, expected:string[], message:string) {
  try {
    return await eventually(async () => {
      const actual = await jobStates(f,runId);
      return actual.length===expected.length && actual.every((state,index)=>state===expected[index]) || undefined;
    },message);
  } catch (error) {
    const {rows} = await f.db.pool.query<{state:string;attempts:number;last_error:string|null}>(`SELECT state,attempts,last_error
      FROM mail_delivery WHERE notice_template='query.filter-subscription' AND notice_reference=$1 ORDER BY state,id`,[runId]);
    throw new Error(message+': '+JSON.stringify(rows),{cause:error});
  }
}

function setOwnerQuota(t:TestContext,value:string) {
  const previous = process.env.FILTER_SUBSCRIPTION_PENDING_MAIL;
  process.env.FILTER_SUBSCRIPTION_PENDING_MAIL = value;
  t.after(() => {
    if (previous===undefined) delete process.env.FILTER_SUBSCRIPTION_PENDING_MAIL;
    else process.env.FILTER_SUBSCRIPTION_PENDING_MAIL = previous;
  });
}

test('a capped filter subscription owner cannot delay another owner or escape quota by deleting a run',async t => {
  setOwnerQuota(t,'2');
  const f = await mailFixture(t);
  const adminInbox = await f.recipient(f.admin);
  await f.recipient(f.member);
  await f.recipient(f.viewer);
  await verify(f,f.admin,f.member,f.viewer);
  const groupId = await group(f,f.admin,f.member,f.viewer);
  const large = await subscribe(f,f.admin,'Старая групповая рассылка',{kind:'group',id:groupId});
  const initialRun = await large.run();
  await expectJobs(f,initialRun,['queued','queued'],'first owner did not fill its offline quota');
  assert.equal(await large.run(),initialRun);
  const {rows:[progress]} = await f.db.pool.query<{fanout_complete:boolean;delivered_through:string|null}>(
    'SELECT fanout_complete,delivered_through FROM query_filter_subscription_runs WHERE id=$1',[initialRun]);
  assert.equal(progress?.fanout_complete,false);
  assert.ok(progress?.delivered_through);

  const independent = await subscribe(f,f.member,'Личная смена диспетчера');
  const independentRun = await independent.run();
  await expectJobs(f,independentRun,['queued'],'offline backlog delayed another owner');
  await response(await f.request(f.admin,large.url+'?version='+large.version,'DELETE'),204);
  const replacement = await subscribe(f,f.admin,'Новая рассылка диспетчера');
  const replacementRun = await replacement.run();
  const another = await subscribe(f,f.member,'Сменные заявки');
  const anotherRun = await another.run();
  await expectJobs(f,anotherRun,['queued'],'another owner could not acquire its second turn');
  assert.deepEqual(await jobStates(f,replacementRun),[]);
  assert.deepEqual(await jobStates(f,initialRun),['queued','queued']);

  await f.configureSmtp();
  await expectJobs(f,initialRun,['skipped','skipped'],'deleted subscription kept sending old mail');
  await expectJobs(f,replacementRun,['sent'],'SMTP recovery did not free the owner quota');
  await expectJobs(f,independentRun,['sent'],'the first independent delivery did not recover');
  await expectJobs(f,anotherRun,['sent'],'the second independent delivery did not recover');
  const subjects = (await readMailbox(adminInbox)).flatMap(message=>message.subject??[]);
  assert.equal(subjects.filter(subject=>subject.includes('Новая рассылка диспетчера')).length,1);
  assert.ok(!subjects.some(subject=>subject.includes('Старая групповая рассылка')));
});

test('the running subscription worker adopts the shared pending-mail limit while SMTP is offline',async t => {
  setOwnerQuota(t,'2');
  const f = await mailFixture(t);
  const recipients = [f.admin,f.member,f.viewer];
  for (const user of recipients) await f.recipient(user);
  await verify(f,...recipients);
  const groupId = await group(f,...recipients);
  const subscription = await subscribe(f,f.admin,'Лимит сводок склада',{kind:'group',id:groupId});
  const runId = await subscription.run();
  await expectJobs(f,runId,['queued','queued'],'initial quota was not respected');
  const url = '/admin/mail/queue/limits';
  const limits = await response<{version:number;ownerInFlight:number;workerBatch:number;subscriptionPending:number}>(
    await f.request(f.admin,url),200);
  assert.equal(limits.subscriptionPending,2);
  await response(await f.request(f.admin,url,'PATCH',{...limits,subscriptionPending:3}),200);
  await expectJobs(f,runId,['queued','queued','queued'],'running fanout did not pick up the new quota');
});

test('a restarted filter subscription worker continues a partial group without duplicating mail',async t => {
  setOwnerQuota(t,'2');
  const f = await mailFixture(t);
  const recipients = [f.admin,f.member,f.viewer];
  const inboxes = [];
  for (const user of recipients) inboxes.push(await f.recipient(user));
  await verify(f,...recipients);
  const groupId = await group(f,...recipients);
  const subscription = await subscribe(f,f.admin,'Групповой отчёт после перезапуска',{kind:'group',id:groupId});
  const runId = await subscription.run();
  await expectJobs(f,runId,['queued','queued'],'worker did not leave a partial group run');
  await f.app.get(FilterSubscriptionWorker).onModuleDestroy();

  const restarted = new FilterSubscriptionWorker(f.db,f.app.get(AccessService),f.app.get(SavedFilters));
  restarted.onApplicationBootstrap();
  try {
    await f.configureSmtp();
    await expectJobs(f,runId,['sent','sent','sent'],'restarted worker did not deliver the remaining group mail');
    const {rows:[progress]} = await f.db.pool.query<{fanout_complete:boolean}>(
      'SELECT fanout_complete FROM query_filter_subscription_runs WHERE id=$1',[runId]);
    assert.equal(progress?.fanout_complete,true);
    for (const inbox of inboxes) {
      const messages = await readMailbox(inbox);
      assert.equal(messages.filter(message=>message.subject?.includes('Групповой отчёт после перезапуска')).length,1);
    }
  } finally {
    await restarted.onModuleDestroy();
  }
});

test('queued filter digests recheck group grant and membership, active account and subscription version on SMTP recovery',async t => {
  const f = await mailFixture(t);
  const adminInbox = await f.recipient(f.admin);
  const memberInbox = await f.recipient(f.member);
  const viewerInbox = await f.recipient(f.viewer);
  const formerMemberInbox = await f.recipient(f.outsider);
  await verify(f,f.admin,f.member,f.viewer,f.outsider);
  const groupId = await group(f,f.member,f.admin,f.outsider);
  await response(await f.request(f.admin,groupGrant,'PUT',{allUsers:false,groupIds:[groupId]}),200);
  await f.issue('Проверить сменную накладную');
  const shared = await subscribe(f,f.member,'Рассылка для группы со сменившимися правами',{kind:'group',id:groupId});
  const membersOnly = await subscribe(f,f.admin,'Рассылка для текущих диспетчеров',{kind:'group',id:groupId},'ORDER BY key ASC');
  const disabled = await subscribe(f,f.viewer,'Рассылка выключенного пользователя');
  const edited = await subscribe(f,f.admin,'Обновлённая сменная рассылка');
  const sharedRun = await shared.run();
  const membersRun = await membersOnly.run();
  const disabledRun = await disabled.run();
  const editedRun = await edited.run();
  await expectJobs(f,sharedRun,['queued','queued','queued'],'group digest was not queued before grant removal');
  await expectJobs(f,membersRun,['queued','queued','queued'],'group digest was not queued before membership removal');
  await expectJobs(f,disabledRun,['queued'],'personal digest was not queued before account deactivation');
  await expectJobs(f,editedRun,['queued'],'digest was not queued before editing its subscription');

  await response(await f.request(f.admin,groupGrant,'PUT',{allUsers:false,groupIds:[]}),200);
  await response(await f.request(f.admin,'/permissions/directory/groups/'+groupId+'/members/'+f.outsider.id,'DELETE'),204);
  await response(await f.request(f.admin,'/users/'+f.viewer.id,'PATCH',{active:false}),200);
  const updated = await response<Subscription>(await f.request(f.admin,edited.url,'PATCH',
    {version:edited.version,onlyWhenResults:true}),200);
  const currentRun = await response<{runId:string}>(await f.request(f.admin,edited.url+'/run','POST',
    {version:updated.version}),202);
  await expectJobs(f,currentRun.runId,['queued'],'updated subscription was not queued');
  await f.configureSmtp();
  await expectJobs(f,sharedRun,['skipped','skipped','skipped'],'revoked group subscription sent mail');
  await expectJobs(f,membersRun,['sent','sent','skipped'],'group digest used stale recipient membership');
  const {rows:[formerMember]} = await f.db.pool.query<{state:string}>(`SELECT state FROM mail_delivery
    WHERE notice_template='query.filter-subscription' AND notice_reference=$1 AND user_id=$2`,[membersRun,f.outsider.id]);
  assert.equal(formerMember?.state,'skipped');
  await expectJobs(f,disabledRun,['skipped'],'disabled account received a stale digest');
  await expectJobs(f,editedRun,['skipped'],'superseded subscription version still sent mail');
  await expectJobs(f,currentRun.runId,['sent'],'valid subscription version did not send');

  const current = (await readMailbox(adminInbox)).filter(message=>message.subject?.includes('Обновлённая сменная рассылка'));
  assert.equal(current.length,1);
  assert.match(current[0]?.text??'',/Проверить сменную накладную/);
  for (const inbox of [adminInbox,memberInbox,viewerInbox]) {
    assert.ok(!(await readMailbox(inbox)).some(message=>message.subject?.includes('сменившимися правами') ||
      message.subject?.includes('выключенного пользователя')));
  }
  assert.ok(!(await readMailbox(formerMemberInbox)).some(message=>message.subject?.includes('Рассылка для текущих диспетчеров')));
});
