import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defaultMailPreferences, type Worklog} from '@taskcup/shared';
import {readMailbox} from './fixtures/greenmail';
import {eventually, mailFixture} from './fixtures/mail-test';
import {smtpRelay} from './fixtures/smtp-relay';
import {response} from './issues-fixture';

const worklogOnly = {...defaultMailPreferences, events: {...defaultMailPreferences.events, created: false}};
const happenedAt = '2026-11-22T06:35:00Z';
const displayDate = new Intl.DateTimeFormat('en', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Athens',
}).format(new Date(happenedAt));

test('public worklog mail shows author, duration, local date and escaped comment along with estimates', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const recipient = await f.recipient(f.member);
  const issue = await f.issue('Подготовить заявки на фасовку');
  const path = '/issues/' + issue.key;
  await response(await f.request(f.admin, path, 'PATCH', {extensions: {originalEstimate: '6h'}}), 200);
  const logged = 'Сверка накладных <B-009> & упаковка';
  await response(await f.request(f.admin, path + '/worklogs', 'POST', {
    seconds: '2h', startedAt: happenedAt, comment: logged,
  }), 201);
  const secret = 'Внутренняя проверка причин списания';
  await response(await f.request(f.admin, path + '/worklogs', 'POST', {
    seconds: '1h', startedAt: '2026-11-22T09:35:00Z', comment: secret, visibility: {kind: 'role', id: 'admin'},
  }), 201);
  const job = await eventually(async () =>
    (await f.queue(issue.id)).find(row => row.user_id === f.member.id && row.count >= 3),
  'estimates and work were not queued');
  assert.equal(job.count, 3);
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE id=$1', [job.id]);
  const mail = await eventually(async () => (await readMailbox(recipient))[0], 'the time tracking email was not sent');
  for (const body of [mail.text ?? '', String(mail.html)]) {
    assert.match(body, /Original estimate/);
    assert.match(body, /Remaining estimate/);
    assert.ok(body.includes('6h') && body.includes('4h'));
    assert.ok(body.includes('Архивариус Декораций · Work logged'));
    assert.ok(body.includes(displayDate));
    assert.match(body, /Time spent[^\n]*2h/);
    assert.ok(!body.includes(secret));
  }
  assert.ok(mail.text?.includes(logged));
  assert.ok(String(mail.html).includes('Сверка накладных &lt;B-009&gt; &amp; упаковка'));
});

test('restricted worklog mail reaches eligible recipients and is dropped if visibility changes while queued', async t => {
  const relay = await smtpRelay(t, 'healthy');
  const f = await mailFixture(t);
  await f.configureSmtp('127.0.0.1', relay.port);
  const reviewer = await f.user('Наблюдатель Команды');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [f.main.id, reviewer.id]);
  const recipients = {
    reviewer: await f.recipient(reviewer, worklogOnly),
    admin: await f.recipient(f.admin, worklogOnly),
  };
  const issue = await f.issue('Пересчитать остатки в зоне разгрузки', reviewer.id);
  const path = '/issues/' + issue.key + '/worklogs';
  const first = 'Проверка ведомости закрытых расхождений';
  await response(await f.request(f.member, path, 'POST', {
    seconds: '45m', startedAt: happenedAt, comment: first, visibility: {kind: 'role', id: 'member'},
  }), 201);
  const firstJob = await eventually(async () =>
    (await f.queue(issue.id)).find(row => row.user_id === reviewer.id && row.count === 1),
  'authorized restricted worklog was not queued');
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE id=$1', [firstJob.id]);
  const received = await eventually(async () => (await readMailbox(recipients.reviewer))[0], 'restricted worklog was not sent');
  for (const body of [received.text ?? '', String(received.html)]) {
    assert.ok(body.includes(first));
    assert.ok(body.includes('Ведущий Карандашей · Work logged'));
    assert.ok(body.includes(displayDate));
    assert.match(body, /Time spent[^\n]*45m/);
  }
  assert.ok(!(await f.queue(issue.id)).some(row => row.user_id === f.admin.id));

  relay.mode('unavailable');
  const second = await response<Worklog>(await f.request(f.member, path, 'POST', {
    seconds: '10m', startedAt: happenedAt, comment: 'Не отправлять после отзыва доступа',
    visibility: {kind: 'role', id: 'member'},
  }), 201);
  const secondJob = await eventually(async () =>
    (await f.queue(issue.id)).find(row => row.id !== firstJob.id && row.user_id === reviewer.id),
  'second restricted worklog was not queued');
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE id=$1', [secondJob.id]);
  await eventually(async () =>
    (await f.queue(issue.id)).find(row => row.id === secondJob.id && row.state === 'retry'),
  'restricted worklog was not retained during the SMTP outage');
  relay.mode('holdDataPermission');
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE id=$1', [secondJob.id]);
  await eventually(async () => relay.stats().dataReady === 2 ? true : undefined,
    'SMTP did not reach DATA on retry');
  await f.db.pool.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [f.main.id, reviewer.id]);
  await response(await f.request(reviewer, '/issues/' + issue.key), 200);
  await response(await f.request(f.member, path + '/' + second.id), 200);
  assert.equal((await f.request(reviewer, path + '/' + second.id)).status, 404);
  relay.mode('healthy');
  await eventually(async () =>
    (await f.queue(issue.id)).find(row => row.id === secondJob.id && row.state === 'skipped'),
  'queued restricted worklog was not skipped after visibility changed');
  assert.equal((await readMailbox(recipients.reviewer)).length, 1);
  assert.equal((await readMailbox(recipients.admin)).length, 0);
  assert.equal(relay.stats().accepted, 1);
});

test('grouped mail renders a rich document beside attachment names and a literal worklog comment', async t => {
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member);
  await f.configureSmtp();
  const issue = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{
    title:'Разгрузить поддоны', assigneeId:f.member.id,
    description:{type:'doc',version:1,content:[{type:'paragraph',content:[
      {type:'text',text:'Сверить с ведомостью',marks:[{type:'strong'}]},
    ]}]},
  }),201);
  const prefix = '/issues/'+issue.key;
  const upload = new FormData();
  upload.append('file',new Blob(['Приёмка']),'Акт & склад.txt');
  await response(await fetch(f.base+prefix+'/attachments',{method:'POST',body:upload,headers:{
    cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1',
  }}),201);
  const note = '**Упаковка** <уточнить>';
  await response(await f.request(f.admin,prefix+'/worklogs','POST',{
    seconds:1800, startedAt:'2026-11-22T08:00:00Z', comment:note,
  }),201);
  const rule = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',{
    name:'Памятка диспетчеру', enabled:true, trigger:{kind:'manual',inputs:[]},
    steps:[{kind:'comment',body:'Для диспетчера — {{issue.description}}'}],
  }),201);
  await response(await f.request(f.admin,prefix+'/automation/rules/'+rule.id+'/run','POST',{inputs:{}}),202);
  const job = await eventually(async () => (await f.db.pool.query<{id:string}>(`
    SELECT id FROM mail_delivery WHERE issue_id=$1 AND user_id=$2
      AND EXISTS (SELECT FROM jsonb_array_elements(items) x WHERE x->>'kind'='created')
      AND EXISTS (SELECT FROM jsonb_array_elements(items) x WHERE x->'fields' ? 'attachment')
      AND EXISTS (SELECT FROM jsonb_array_elements(items) x WHERE x ? 'worklogId')
      AND EXISTS (SELECT FROM jsonb_array_elements(items) x WHERE x ? 'commentId')
  `,[issue.id,f.member.id])).rows[0], 'creation, attachment, automation comment and logged work did not reach the same delivery');
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE id=$1',[job.id]);
  const message = await eventually(async () => (await readMailbox(inbox))[0],'grouped mail did not arrive');
  for (const literal of ['Сверить с ведомостью','Для диспетчера — Сверить с ведомостью','Акт & склад.txt',note]) assert.ok(message.text?.includes(literal));
  const html = String(message.html);
  assert.match(html,/<strong>Сверить с ведомостью<\/strong>/);
  assert.ok(html.includes('Акт &amp; склад.txt'));
  assert.ok(html.includes('**Упаковка** &lt;уточнить&gt;'));
});
