import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {MailNotices} from '../src/modules/mail';
import {issueFixture,response} from './issues-fixture';

test('weekly and monthly status mail runs once and delivery rechecks access and subscriptions', async t => {
  const f = await issueFixture(t);
  const route = '/admin/goals/schedule';
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const settings = await response<{version: number}>(await f.request(f.admin, route), 200);
  await response(await f.request(f.member, route), 403);
  await response(await f.request(f.admin, route, 'PUT', {...settings, goalDigestDay: 40}), 400);
  await response(await f.request(f.admin, route, 'PUT', {...settings, hour: 7}), 200);
  await response(await f.request(f.admin, route, 'PUT', {...settings, hour: 8}), 409);
  const project = '/projects/' + f.main.id;
  const {id: goal} = await response<{id: string}>(await f.request(f.admin, project + '/goals', 'POST',
    {name: 'Надёжная доставка', ownerId: f.member.id}), 201);
  const updatePath = project + '/goals/' + goal + '/updates';
  await response(await f.request(f.viewer, project + '/goals/' + goal + '/follow', 'PUT',{following:true}), 200);
  await response(await f.request(f.viewer, project + '/status-updates/follow', 'PUT',{following:true}), 200);
  // User preferences accept IANA names in either case.
  await f.db.pool.query("UPDATE users SET time_zone='america/los_angeles' WHERE id=$1",[f.viewer.id]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=ANY($1::uuid[])',
    [[f.viewer.id,f.member.id,f.admin.id]]);
  const text = 'На тестовом складе перенесли сроки приёмки.';
  const {id: goalUpdate} = await response<{id: string}>(await f.request(f.member, updatePath,'POST',{status:'at_risk',body:text}),201);
  const lateFebruary = 'Диспетчеры закончили настройку в конце февраля.';
  const laterMarch = 'После мартовской сводки настроили новый маршрут.';
  const late = await response<{id:string}>(await f.request(f.member,updatePath,'POST',{status:'at_risk',body:lateFebruary}),201);
  const later = await response<{id:string}>(await f.request(f.member,updatePath,'POST',{status:'at_risk',body:laterMarch}),201);
  const {id: projectUpdate} = await response<{id: string}>(await f.request(f.admin, project + '/status-updates','POST',
    {status:'on_track',body:'Новое расписание рейсов согласовано.'}),201);
  await f.db.pool.query("UPDATE goal_status_updates SET created_at='2027-03-02 10:00+00' WHERE id=ANY($1::uuid[])",
    [[goalUpdate,projectUpdate]]);
  await f.db.pool.query(`UPDATE goal_status_updates SET created_at=CASE WHEN id=$1 THEN '2027-02-22 10:00+00'::timestamptz
    ELSE '2027-03-22 10:00+00'::timestamptz END WHERE id IN ($1,$2)`,[late.id,later.id]);
  const {GoalSchedule} = await import('../src/modules/goals/schedule');
  const schedule = f.app.get(GoalSchedule);
  await schedule.enqueueDue(new Date('2027-03-08T14:00:00Z'));
  assert.equal((await f.db.pool.query(`SELECT FROM goal_schedule_windows WHERE time_zone='america/los_angeles'
    AND (kind,period) IN (('project-digest','2027-03-08'),('goal-digest','2027-03-01'))`)).rowCount,0);
  const now = new Date('2027-03-08T16:00:00Z');
  await Promise.all([schedule.enqueueDue(now),schedule.enqueueDue(now)]);
  const rows = async () => (await f.db.pool.query<{notice_reference: string; notice_template: string; user_id: string}>(`
    SELECT notice_reference,notice_template,user_id FROM mail_delivery
    WHERE notice_template IN ('goals.schedule.project-digest','goals.schedule.goal-digest')
      AND user_id=$1`, [f.viewer.id])).rows;
  for (let i=0; i<200 && (await rows()).length<2; i++) await delay(30);
  const first = await rows();
  assert.equal(first.length,2);
  const notices = f.app.get(MailNotices);
  const actor = {id:f.viewer.id,sysadmin:false,sessionId:'',language:'ru' as const};
  const goalDigest = first.find(row => row.notice_template === 'goals.schedule.goal-digest')!;
  const march = await notices.render(goalDigest.notice_template,goalDigest.notice_reference,actor,f.db.pool);
  assert.ok(march);
  assert.ok(march.text.includes(text));
  assert.ok(march.text.includes(lateFebruary), 'The March digest includes updates after the February cutoff');
  assert.ok(!march.text.includes(laterMarch));
  await schedule.enqueueDue(now);
  assert.equal((await rows()).length,2);
  await response(await f.request(f.viewer, project + '/goals/' + goal + '/follow','PUT',{following:false}),200);
  assert.equal(await notices.render(goalDigest.notice_template,goalDigest.notice_reference,actor,f.db.pool),undefined);
  const projectDigest = first.find(row => row.notice_template === 'goals.schedule.project-digest')!;
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,f.viewer.id]);
  assert.equal(await notices.render(projectDigest.notice_template,projectDigest.notice_reference,actor,f.db.pool),undefined);
  const {id: home} = await response<{id:string}>(await f.request(f.member,'/goals/home-projects','POST',{name:'Запуск склада'}),201);
  await schedule.enqueueDue(new Date('2027-04-02T14:00:00Z'));
  const reminders = async () => (await f.db.pool.query<{id:string; source:string; kind:string; user_id:string; project_id:string}>(`
    SELECT s.id,s.source,s.kind,s.user_id,s.project_id FROM goal_schedule_notices s
    JOIN mail_delivery m ON m.notice_reference=s.id::text AND m.user_id=s.user_id
    WHERE s.kind IN ('project-reminder','goal-reminder') AND s.period BETWEEN '2027-03-29' AND '2027-04-02'`)).rows;
  for (let i=0; i<200 && (await reminders()).length<3; i++) await delay(30);
  const due = await reminders();
  assert.deepEqual(due.map(row => [row.source,row.kind,row.user_id,row.project_id]).sort(), [
    ['home','project-reminder',f.member.id,home],
    ['taskcup','goal-reminder',f.member.id,f.main.id],
    ['taskcup','project-reminder',f.admin.id,f.main.id],
  ]);
  const reminder = due.find(row => row.kind === 'goal-reminder')!;
  const member = {id:f.member.id,sysadmin:false,sessionId:'',language:'ru' as const};
  const message = await notices.render('goals.schedule.goal-reminder',reminder.id,member,f.db.pool);
  assert.match(message?.text ?? '', /Надёжная доставка/);

  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[f.main.id,f.viewer.id]);
  await response(await f.request(f.viewer, project + '/goals/' + goal + '/follow','PUT',{following:true}),200);
  const aprilSettings = await response<{version:number}>(await f.request(f.admin,route),200);
  await response(await f.request(f.admin,route,'PUT',{...aprilSettings,goalDigestDay:24}),200);
  await schedule.enqueueDue(new Date('2027-04-24T16:00:00Z'));
  const aprilReceipt = async () => (await f.db.pool.query<{notice_reference:string}>(`
    SELECT m.notice_reference FROM mail_delivery m JOIN goal_schedule_notices n ON n.id::text=m.notice_reference
    WHERE m.user_id=$1 AND m.notice_template='goals.schedule.goal-digest' AND n.period='2027-04-01'`,[f.viewer.id])).rows[0];
  for (let i=0; i<200 && !(await aprilReceipt()); i++) await delay(30);
  const april = await notices.render(goalDigest.notice_template,(await aprilReceipt())!.notice_reference,actor,f.db.pool);
  assert.ok(april?.text.includes(laterMarch), 'The April digest includes updates after the March cutoff');
  assert.ok(!april?.text.includes(lateFebruary));
  assert.ok(!april?.text.includes(text));

  await f.db.pool.query("UPDATE project_goals SET archived_at=now() WHERE id=$1",[goal]);
  assert.equal(await notices.render('goals.schedule.goal-reminder',reminder.id,member,f.db.pool),undefined);
});
