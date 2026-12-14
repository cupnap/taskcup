import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {FilterSubscription, OwnedFilterSubscription} from '@taskcup/shared';
import {nextSubscriptionRun} from '../src/modules/query/subscription-schedule';
import {issueFixture, rejected, response} from './issues-fixture';

const zone = 'Europe/Athens';
const at = new Date('2028-04-04T00:00:00Z');
const cron = (expression:string, after = at) =>
  nextSubscriptionRun({kind:'cron',timeZone:zone,expression},after)?.toISOString();

const quartz = {
  '0 4/7 16 * * ?':'2028-04-04T13:04:00.000Z',
  '0 24 11 3/7 * ?':'2028-04-10T08:24:00.000Z',
  '0 38 6 L-4 * ?':'2028-04-26T03:38:00.000Z',
  '0 54 17 ? * 4L':'2028-04-26T14:54:00.000Z',
  '0 54 17 ? * WEDL':'2028-04-26T14:54:00.000Z',
  '0 23 10 9W * ?':'2028-04-10T07:23:00.000Z',
  '0 41 13 ? * TUE#3':'2028-04-18T10:41:00.000Z',
  '0 41 13 ? * TUES#3':'2028-04-18T10:41:00.000Z',
  '0 32 7 11 JUL ? 2099':'2099-07-11T04:32:00.000Z',
  '0 19 14 ? * THU-SAT':'2028-04-06T11:19:00.000Z',
  '0 19 14 ? * 5-7':'2028-04-06T11:19:00.000Z',
  '0 16 19 LW * ?':'2028-04-28T16:16:00.000Z',
  '0 25 9 ? * *':'2028-04-04T06:25:00.000Z',
  '0 25 9 * * ?':'2028-04-04T06:25:00.000Z',
  '0 * 21 * * ?':'2028-04-04T18:00:00.000Z',
  '0 7/9 6,22 * * ?':'2028-04-04T03:07:00.000Z',
  '0 32-37 18 * * ?':'2028-04-04T15:32:00.000Z',
  '0 3/14 * * * ? *':'2028-04-04T00:03:00.000Z',
  '0 17,48 6 ? 6 THU':'2028-06-01T03:17:00.000Z',
  '0 31 16 ? * SUN-TUE':'2028-04-04T13:31:00.000Z',
  '0 44 6 22 * ?':'2028-04-22T03:44:00.000Z',
  '0 12 20 L * ?':'2028-04-30T17:12:00.000Z',
  '0 28 10 ? * 2L':'2028-04-24T07:28:00.000Z',
  '0 52 15 ? * 5#3':'2028-04-20T12:52:00.000Z',
  '0 27 6 ? * L':'2028-04-08T03:27:00.000Z',
  '0 19 22 ? * SUNL':'2028-04-30T19:19:00.000Z',
  '0 11 7 1W 7 ?':'2028-07-03T04:11:00.000Z',
};
for (const [expression, expected] of Object.entries(quartz)) test('Next run for Quartz expression '+expression, () => {
  assert.equal(cron(expression),expected);
});

test('Quartz steps repeat within an hour and across calendar days', () => {
  assert.equal(cron('0 4/7 16 * * ?',new Date('2028-04-04T13:04:00Z')),'2028-04-04T13:11:00.000Z');
  assert.equal(cron('0 24 11 3/7 * ?',new Date('2028-04-10T08:24:00Z')),'2028-04-17T08:24:00.000Z');
});

test('Quartz cron supports explicit years and year ranges', () => {
  assert.equal(cron('0 36 9 ? JUN THU 2031'),'2031-06-05T06:36:00.000Z');
  const expression = '0 32 18 ? AUG 5#2 2011-2013';
  assert.equal(cron(expression,new Date('2012-08-01T00:00:00Z')),'2012-08-09T15:32:00.000Z');
  assert.equal(cron(expression),undefined);
});

test('Athens schedules use local midnight for a 1440-minute interval, including daylight saving changes', () => {
  const schedule = {kind:'interval' as const,minutes:1440,timeZone:zone};
  assert.equal(nextSubscriptionRun(schedule,at)?.toISOString(),'2028-04-04T21:00:00.000Z');
  const beforeChange = new Date('2028-03-25T22:00:00Z');
  assert.equal(nextSubscriptionRun(schedule,beforeChange,beforeChange)?.toISOString(),'2028-03-26T21:00:00.000Z');
});

test('Athens wall clock schedules handle fall-back once, and advance a non-existent spring-forward time', () => {
  const first = new Date('2028-10-29T00:16:00Z');
  const previous = new Date('2028-03-25T01:16:00Z');
  for (const schedule of [
    {kind:'daily' as const,time:'03:16',timeZone:zone},
    {kind:'cron' as const,expression:'0 16 3 * * ?',timeZone:zone},
  ]) {
    assert.equal(nextSubscriptionRun(schedule,first,first)?.toISOString(),'2028-10-30T01:16:00.000Z');
    assert.equal(nextSubscriptionRun(schedule,previous,previous)?.toISOString(),'2028-03-26T01:00:00.000Z');
  }
  assert.equal(cron('0 26 6 31 4 ?'),undefined);
});

const draft = {recipient:{kind:'personal'},schedule:{kind:'daily',time:'08:00',timeZone:zone},onlyWhenResults:true};
type Owned = {id:string;version:number;filterName:string|null;pauseReason:string|null;nextRunAt:string|null};

test('revoking access pauses an owned subscription, hides filter data and requires explicit resume',async t => {
  const f = await issueFixture(t);
  const secret = 'Сверка закрытых накладных';
  const {id} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:secret,q:'project = SHIP',share:{kind:'all'},
  }),201);
  const filter = '/query/filters/'+id;
  const root = filter+'/subscriptions';
  const created = await response<Owned>(await f.request(f.member,root,'POST',draft),201);
  const endpoint = root+'/'+created.id;
  const changeShare = (kind:string) => f.request(f.admin,filter,'PATCH',{share:{kind}});
  await response(await changeShare('private'),200);
  await rejected(await f.request(f.member,filter),404,'NOT_FOUND');
  const paused = await response<Owned>(await f.request(f.member,endpoint),200);
  assert.equal(paused.pauseReason,'filter-access');
  assert.equal(paused.nextRunAt,null);
  const all = await response<{items:Owned[]}>(await f.request(f.member,'/query/subscriptions'),200);
  assert.equal(all.items.find(item=>item.id===created.id)?.filterName,null);
  assert.ok(!JSON.stringify(all).includes(secret));
  await rejected(await f.request(f.outsider,endpoint),404,'NOT_FOUND');
  await rejected(await f.request(f.member,endpoint+'/resume','POST',{version:paused.version}),404,'NOT_FOUND');
  await response(await changeShare('all'),200);
  const stillPaused = await response<Owned>(await f.request(f.member,endpoint),200);
  assert.equal(stillPaused.pauseReason,'filter-access');
  await rejected(await f.request(f.member,endpoint+'/run','POST',{version:stillPaused.version}),409,'FILTER_SUBSCRIPTION_PAUSED');
  const active = await response<Owned>(await f.request(f.member,endpoint+'/resume','POST',{version:stillPaused.version}),200);
  assert.equal(active.pauseReason,null);
  assert.ok(active.nextRunAt);
  // The revoke/restore pair completes before a worker poll or subscription read.
  await response(await changeShare('private'),200);
  await response(await changeShare('all'),200);
  const pausedAgain = await response<Owned>(await f.request(f.member,endpoint),200);
  assert.equal(pausedAgain.pauseReason,'filter-access');
  assert.equal(pausedAgain.nextRunAt,null);
  await response(await changeShare('private'),200);
  const removable = await response<Owned>(await f.request(f.member,endpoint),200);
  await response(await f.request(f.member,endpoint+'?version='+removable.version,'DELETE'),204);
  await rejected(await f.request(f.member,endpoint),404,'NOT_FOUND');
});

test('group subscription limits are versioned admin settings and apply across filters',async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const settings = '/admin/filter-subscriptions';
  await rejected(await f.request(f.member,settings),403,'FORBIDDEN');
  const current = await response<{version:number}>(await f.request(f.admin,settings),200);
  const limit = {version:current.version,maxPerOwner:1,minIntervalMinutes:30};
  await rejected(await f.request(f.admin,settings,'PATCH',{...limit,maxPerOwner:-1}),400,'INVALID_INPUT');
  await response(await f.request(f.admin,settings,'PATCH',limit),200);
  await rejected(await f.request(f.admin,settings,'PATCH',limit),409,'FILTER_SUBSCRIPTION_SETTINGS_CHANGED');
  const {rows:[group]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_groups(name) VALUES ('Приёмка грузов') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2)',[group!.id,f.admin.id]);
  const urls = [];
  for (const name of ['Приёмка с утра','Приёмка вечером']) {
    const {id} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{name,q:'project = SHIP'}),201);
    urls.push('/query/filters/'+id+'/subscriptions');
  }
  const body = {...draft,recipient:{kind:'group',id:group!.id}};
  await rejected(await f.request(f.admin,urls[0]!,'POST',{...body,schedule:{kind:'interval',minutes:5,timeZone:zone}}),400,'FILTER_SUBSCRIPTION_INTERVAL');
  await response(await f.request(f.admin,urls[0]!,'POST',body),201);
  await rejected(await f.request(f.admin,urls[1]!,'POST',body),409,'FILTER_SUBSCRIPTION_GROUP_LIMIT');
  await response(await f.request(f.admin,urls[1]!,'POST',draft),201);
});

test('an interval without an explicit zone uses the subscriber profile, and malformed schedules return 400',async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET time_zone=$2 WHERE id=$1',[f.member.id,zone]);
  const {id} = await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{
    name:'Расписание местной смены',q:'project = SHIP',
  }),201);
  const url = '/query/filters/'+id+'/subscriptions';
  const interval = {kind:'interval',minutes:1440};
  const sub = await response<{id:string;version:number;schedule:object;nextRunAt:string}>(
    await f.request(f.member,url,'POST',{...draft,schedule:interval}),201);
  assert.deepEqual(sub.schedule,{...interval,timeZone:zone});
  const clock = new Intl.DateTimeFormat('en',{hourCycle:'h23',hour:'2-digit',minute:'2-digit',timeZone:zone});
  assert.equal(clock.format(new Date(sub.nextRunAt)),'00:00');
  for (const expression of ['0 0 25 * * ?','0 26 6 31 4 ?','0 0 0 * * *','* * * * * ? * *','0 0 0 L-31 * ?']) {
    await rejected(await f.request(f.member,url,'POST',{...draft,schedule:{kind:'cron',timeZone:zone,expression}}),400,'INVALID_INPUT');
  }
  await rejected(await f.request(f.member,url+'/malformed/resume','POST',{version:sub.version}),400,'INVALID_INPUT');
});

test('a policy change defers due group cron runs and edits cannot bypass the cooldown',async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {id:filterId} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Почасовая отчётность склада',q:'project = SHIP',
  }),201);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES ('Ночной склад') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2)',[group!.id,f.admin.id]);
  const url = '/query/filters/'+filterId+'/subscriptions';
  const schedule = {kind:'cron',timeZone:zone,expression:'0 * * * * ?'};
  const sub = await response<Owned>(await f.request(f.admin,url,'POST',{...draft,schedule,recipient:{kind:'group',id:group!.id}}),201);
  const endpoint = url+'/'+sub.id;
  await response(await f.request(f.admin,endpoint+'/run','POST',{version:sub.version}),202);
  const settingsUrl = '/admin/filter-subscriptions';
  const current = await response<{version:number;maxPerOwner:number}>(await f.request(f.admin,settingsUrl),200);
  await response(await f.request(f.admin,settingsUrl,'PATCH',{...current,minIntervalMinutes:45}),200);
  const updated = await response<Owned>(await f.request(f.admin,endpoint,'PATCH',{version:sub.version,onlyWhenResults:false}),200);
  await rejected(await f.request(f.admin,endpoint+'/run','POST',{version:updated.version}),409,'FILTER_SUBSCRIPTION_FREQUENCY');
  const {rows:[next]} = await f.db.pool.query<{notBefore:Date}>(`
    UPDATE query_filter_subscriptions SET next_run_at=clock_timestamp()-interval '1 second'
    WHERE id=$1 RETURNING last_run_at+interval '45 minutes' AS "notBefore"`,[sub.id]);
  const deadline = Date.now()+3000;
  while (Date.now()<deadline) {
    const latest = await response<Owned>(await f.request(f.admin,endpoint),200);
    if (Date.parse(latest.nextRunAt??'')>=+next!.notBefore) break;
    await delay(50);
  }
  const latest = await response<Owned>(await f.request(f.admin,endpoint),200);
  assert.ok(Date.parse(latest.nextRunAt??'')>=+next!.notBefore);
  const {rows} = await f.db.pool.query('SELECT id FROM query_filter_subscription_runs WHERE subscription_id=$1',[sub.id]);
  assert.equal(rows.length,1);
});

test('only a current group recipient with filter access can view or opt out of its own copy',async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES ('Отгрузка') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2),($1,$3),($1,$4)',[group!.id,f.admin.id,f.member.id,f.viewer.id]);
  const {id:filterId} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Сводка по отгрузке',q:'project = SHIP',share:{kind:'all'},
  }),201);
  const url = '/query/filters/'+filterId+'/subscriptions';
  const sub = await response<Owned>(await f.request(f.admin,url,'POST',{...draft,recipient:{kind:'group',id:group!.id}}),201);
  const received = '/query/subscriptions/received';
  const optOut = received+'/'+sub.id+'/opt-out';
  assert.deepEqual(await response(await f.request(f.member,received),200),{
    items:[{id:sub.id,filterName:'Сводка по отгрузке',groupName:'Отгрузка',optedOut:false}],nextCursor:null,
  });
  await rejected(await f.request(f.outsider,optOut,'PUT'),404,'NOT_FOUND');
  await rejected(await f.request(f.member,received+'/garbage/opt-out','PUT'),400,'INVALID_INPUT');
  await response(await f.request(f.member,optOut,'PUT'),204);
  await response(await f.request(f.member,optOut,'PUT'),204);
  assert.deepEqual(await response(await f.request(f.member,received),200),{
    items:[{id:sub.id,filterName:'Сводка по отгрузке',groupName:'Отгрузка',optedOut:true}],nextCursor:null,
  });
  await rejected(await f.request(f.outsider,optOut,'DELETE'),404,'NOT_FOUND');
  await rejected(await f.request(f.member,received+'/garbage/opt-out','DELETE'),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,optOut,'DELETE',{optedOut:true}),400,'INVALID_INPUT');
  await response(await f.request(f.member,optOut,'DELETE'),204);
  await response(await f.request(f.member,optOut,'DELETE'),204);
  assert.deepEqual(await response(await f.request(f.member,received),200),{
    items:[{id:sub.id,filterName:'Сводка по отгрузке',groupName:'Отгрузка',optedOut:false}],nextCursor:null,
  });
  const other = await response<{items:unknown[]}>(await f.request(f.viewer,received),200);
  assert.equal(other.items.length,1);
  await response(await f.request(f.admin,'/query/filters/'+filterId,'PATCH',{share:{kind:'private'}}),200);
  assert.deepEqual(await response(await f.request(f.viewer,received),200),{items:[],nextCursor:null});
  const hidden = await response(await f.request(f.viewer,optOut,'PUT'),404);
  assert.deepEqual(hidden,await response(await f.request(f.viewer,
    received+'/00000000-0000-0000-0000-000000000000/opt-out','PUT'),404));
});

test('the scheduler pauses a due subscription after an indirect filter access change',async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES ('Доступ к маршрутам') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2),($1,$3)',[group!.id,f.admin.id,f.member.id]);
  const {id:filterId} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Маршруты закрытого склада',q:'project = SHIP',share:{kind:'group',id:group!.id},
  }),201);
  const url = '/query/filters/'+filterId+'/subscriptions';
  const sub = await response<Owned>(await f.request(f.member,url,'POST',{
    ...draft,schedule:{kind:'cron',timeZone:zone,expression:'0 11 7 19 OCT ? 2083'},
  }),201);
  const membership = '/permissions/directory/groups/'+group!.id+'/members/'+f.member.id;
  await response(await f.request(f.admin,membership,'DELETE'),204);
  for (let read=0;read<2;read++) {
    const detail = await response<Owned>(await f.request(f.member,url+'/'+sub.id),200);
    const byFilter = await response<{items:Owned[]}>(await f.request(f.member,url),200);
    const mine = await response<{items:Owned[]}>(await f.request(f.member,'/query/subscriptions'),200);
    for (const visible of [detail,byFilter.items[0],mine.items[0]]) {
      assert.equal(visible?.pauseReason,'filter-access');
      assert.equal(visible?.nextRunAt,null);
      assert.equal(visible?.version,sub.version);
    }
    assert.equal(mine.items[0]?.filterName,null);
  }
  const {rows:[stored]} = await f.db.pool.query<{version:number;pause_reason:string|null;next_run_at:Date|null}>(
    'SELECT version,pause_reason,next_run_at FROM query_filter_subscriptions WHERE id=$1',[sub.id]);
  assert.equal(stored?.pause_reason,null);
  assert.equal(stored?.version,sub.version);
  assert.ok(stored?.next_run_at);
  await f.db.pool.query("UPDATE query_filter_subscriptions SET next_run_at=now()-interval '1 second' WHERE id=$1",[sub.id]);
  const deadline = Date.now()+5000;
  while (Date.now()<deadline) {
    const {rows:[row]} = await f.db.pool.query<{pause_reason:string}>(
      'SELECT pause_reason FROM query_filter_subscriptions WHERE id=$1',[sub.id]);
    if (row?.pause_reason==='filter-access') break;
    await delay(50);
  }
  await response(await f.request(f.admin,membership,'PUT'),204);
  const paused = await response<Owned>(await f.request(f.member,url+'/'+sub.id),200);
  assert.equal(paused.pauseReason,'filter-access');
  assert.equal(paused.nextRunAt,null);
  assert.equal((await f.db.pool.query('SELECT FROM query_filter_subscription_runs WHERE subscription_id=$1',[sub.id])).rowCount,0);
});

test('S5: owned subscription reads show lost group access without changing the schedule or version',async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_groups(name) VALUES ('Склад Север') RETURNING id");
  const membership = '/permissions/directory/groups/'+group!.id+'/members/'+f.member.id;
  await response(await f.request(f.admin,membership,'PUT'),204);
  const grant = (enabled:boolean) => f.db.pool.query(
    "UPDATE directory_global_grants SET all_users=$1 WHERE action='permission-directory.subscriptions.manage'",[enabled]);
  await grant(true);
  const {id:filterId} = await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{
    name:'Сводка северного склада',q:'project = SHIP',share:{kind:'all'},
  }),201);
  const root = '/query/filters/'+filterId+'/subscriptions';
  const sub = await response<FilterSubscription>(await f.request(f.member,root,'POST',{
    ...draft,recipient:{kind:'group',id:group!.id},
    schedule:{kind:'cron',timeZone:zone,expression:'0 11 7 19 OCT ? 2083'},
  }),201);
  const stored = async () => (await f.db.pool.query(
    'SELECT version,pause_reason,next_run_at,xmin::text FROM query_filter_subscriptions WHERE id=$1',[sub.id])).rows[0];
  const original = await stored();
  const verify = async (reason:null|'recipient-access',groupName:string|null) => {
    const detail = await response<FilterSubscription>(await f.request(f.member,root+'/'+sub.id),200);
    const byFilter = await response<{items:FilterSubscription[]}>(await f.request(f.member,root),200);
    const mine = await response<{items:OwnedFilterSubscription[]}>(await f.request(f.member,'/query/subscriptions'),200);
    assert.equal(mine.items[0]?.filterName,'Сводка северного склада');
    for (const row of [detail,byFilter.items[0],mine.items[0]]) {
      assert.equal(row?.pauseReason,reason);
      assert.equal(row?.nextRunAt,reason ? null : sub.nextRunAt);
      assert.equal(row?.groupName,groupName);
      assert.equal(row?.version,sub.version);
    }
    assert.deepEqual(await stored(),original);
  };
  await verify(null,'Склад Север');
  await response(await f.request(f.admin,membership,'DELETE'),204);
  await verify('recipient-access',null);
  await response(await f.request(f.admin,membership,'PUT'),204);
  await verify(null,'Склад Север');
  await grant(false);
  await verify('recipient-access','Склад Север');
});
