import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultMailPreferences } from '@taskcup/shared';
import { readMailbox } from './fixtures/greenmail';
import { eventually, mailFixture } from './fixtures/mail-test';
import { allowViewerAssignment, rejected, response } from './issues-fixture';

const path = '/admin/mail/templates/notification/en';
const customized = {
  subject: 'Отдел логистики · {{subject}}',
  text: 'Текстовый маршрут: {{issueKey}}\n\n{{content}}\n\nКонец сводки',
  html: 'Сводка <strong>смены</strong> · {{issueTitle}}\n{{content}}\nПроверка завершена',
};
type Template = {version: number; configured: boolean; template: typeof customized};

test('mail template administration previews safely, rejects stale writes, and can restore defaults', async t => {
  const f = await mailFixture(t);
  const original = await response<Template>(await f.request(f.admin, path), 200);
  assert.deepEqual(original, {version: 1, configured: false,
    template: {subject: '{{subject}}', text: '{{content}}', html: '{{content}}'}});
  const input = {version: original.version, template: customized};
  await rejected(await f.request(f.member, path), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, path, 'PUT', input), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, path.replace('/en', '/bad')), 400, 'INVALID_INPUT');
  for (const template of [
    {...customized, subject: 'Уведомление\nBCC: wrong@example.test'},
    {...customized, subject: '{{unknown}}'},
    {...customized, text: '{{content}} {{content}}'},
    {...customized, html: 'Без содержимого'},
    {...customized, html: '{{content}} {{ issueKey'},
    {...customized, text: 'ы'.repeat(5000) + '{{content}}'},
  ]) await rejected(await f.request(f.admin, path, 'PUT', {...input, template}), 400, 'INVALID_INPUT');
  const preview = await response<{subject: string; text: string; html: string}>(
    await f.request(f.admin, path + '/preview', 'POST', {template: customized}), 200);
  assert.match(preview.subject, /^Отдел логистики · \[OPS-127\]/);
  assert.match(preview.html, /Сводка <strong>смены<\/strong>/);
  assert.match(preview.text, /Текстовый маршрут: OPS-127/);
  assert.deepEqual(await response(await f.request(f.admin, path), 200), original);
  const updated = await response<Template>(await f.request(f.admin, path, 'PUT', input), 200);
  assert.deepEqual(updated, {version: 2, configured: true, template: customized});
  await rejected(await f.request(f.admin, path, 'PUT', {version: 1, template: null}), 409, 'CONFLICT');
  assert.deepEqual(await response(await f.request(f.admin, path, 'PUT', {version: 2, template: null}), 200),
    {...original, version: 3});
  const {rows: audit} = await f.db.pool.query("SELECT to_jsonb(a) AS entry FROM audit_entries a WHERE route LIKE '/admin/mail/templates/%' AND method='PUT' AND outcome='success'");
  assert.equal(audit.length, 2);
  assert.doesNotMatch(JSON.stringify(audit), /Отдел логистики|Конец сводки/);
  const {rows: events} = await f.db.pool.query<{payload: unknown}>(
    "SELECT payload FROM outbox_events WHERE type='mail.template.changed' ORDER BY position");
  assert.deepEqual(events.map(({payload}) => payload), [
    {kind:'notification', language:'en', version:2, configured:true},
    {kind:'notification', language:'en', version:3, configured:false},
  ]);
});

test('queued issue email uses the latest locale template and keeps text-only and multipart recipients distinct', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=clock_timestamp()+interval '1 hour'");
  await allowViewerAssignment(f.db);
  const plain = await f.recipient(f.member, {...defaultMailPreferences, format:'text', timing:'immediate'});
  const rich = await f.recipient(f.viewer, {...defaultMailPreferences, format:'html', timing:'immediate'});
  const first = await f.issue('Разгрузка материалов на севере');
  const second = await f.issue('Сверка <накладных> вечерней смены', f.viewer.id);
  await eventually(async () => (await f.queue(second.id))[0], 'Notification was not queued before the template changed');
  assert.deepEqual(await readMailbox(plain), []);
  const version = await response<Template>(await f.request(f.admin, path), 200);
  await response(await f.request(f.admin, path, 'PUT', {version:version.version, template:customized}), 200);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  const firstMail = await eventually(async () => (await readMailbox(plain))[0], 'Expected text-only email');
  assert.equal(firstMail.subject, `Отдел логистики · [${first.key}] ${first.title}`);
  assert.match(firstMail.text ?? '', new RegExp('Текстовый маршрут: ' + first.key));
  assert.ok(!firstMail.html);
  const secondMail = await eventually(async () => (await readMailbox(rich))[0], 'Expected multipart email');
  assert.equal(secondMail.subject, `Отдел логистики · [${second.key}] ${second.title}`);
  assert.match(String(secondMail.html), /Сверка &lt;накладных&gt; вечерней смены/);
  assert.match(String(secondMail.html), /Настройки уведомлений|Notification settings/);
  assert.match(secondMail.text ?? '', /Конец сводки/);
});

test('mail queue errors show retry, failed, uncertain and blocked deliveries without exposing security notices', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=clock_timestamp()+interval '1 hour'");
  const {rows} = await f.db.pool.query<{id: string; state: string}>(`INSERT INTO mail_delivery(user_id,state,last_error)
    SELECT $1,state,error FROM (VALUES ('failed','MAIL_REJECTED'),('uncertain','MAIL_ACK_UNKNOWN'),
      ('retry','MAIL_TEMPORARY'),('queued',NULL),('sent',NULL)) jobs(state,error) RETURNING id,state`, [f.member.id]);
  await f.db.pool.query(`INSERT INTO mail_delivery(user_id,state,security_kind,security_address_hash,security_address_verified_at)
    VALUES($1,'failed','password-changed',repeat('a',64),clock_timestamp())`, [f.member.id]);
  const queue = '/admin/mail/queue?state=errors';
  await rejected(await f.request(f.member, queue), 403, 'FORBIDDEN');
  const errors = async () => (await response<{items: {id: string; state: string}[]}>(await f.request(f.admin, queue), 200)).items
    .map(({id, state}) => [id, state]).sort();
  const expected = (states: string[]) => rows.filter(row => states.includes(row.state)).map(({id, state}) => [id, state]).sort();
  assert.deepEqual(await errors(), expected(['failed','uncertain','retry']));
  await f.db.pool.query('UPDATE mail_smtp SET permanent_failures=1');
  assert.deepEqual(await errors(), expected(['failed','uncertain','retry','queued']));
  const status = await response<{failed:number}>(await f.request(f.admin,'/admin/mail/queue/status'), 200);
  assert.equal(status.failed, 4);
});

test('project and event email templates have independent versions, access and delivery precedence', async t => {
  const f = await mailFixture(t);
  const another = await f.project('DOCK');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[another.id,f.member.id]);
  const globalEvent = path + '?event=created';
  const scoped = '/projects/' + another.id + '/mail/templates/notification/en';
  const projectEvent = scoped + '?event=created';
  const variant = (subject: string) => ({...customized, subject:subject + ' · {{subject}}'});
  await response(await f.request(f.admin, path, 'PUT', {version:1,template:variant('Обычное письмо')}), 200);
  await response(await f.request(f.admin, globalEvent, 'PUT', {version:1,template:variant('Новая задача')}), 200);
  const configured = await response<Template>(await f.request(f.member, projectEvent, 'PUT',
    {version:1,template:variant('Новая задача склада')}), 200);
  assert.equal(configured.version, 2);
  await rejected(await f.request(f.member, globalEvent), 403, 'FORBIDDEN');
  await response(await f.request(f.viewer, '/profile', 'PATCH', {language:'en'}), 200);
  const hidden = await response(await f.request(f.viewer, projectEvent), 404);
  const missing = await response(await f.request(f.viewer, projectEvent.replace(another.id,'9382e266-61b7-4c5a-b836-653cae7dcdd5')), 404);
  assert.deepEqual(hidden, missing);
  assert.deepEqual(hidden,{error:{code:'NOT_FOUND',message:'Resource not found'}});
  await rejected(await f.request(f.member, projectEvent.replace(another.id,'bad')), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, scoped + '?event=custom:garbage'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, projectEvent, 'PUT', {version:1,template:null}), 409, 'CONFLICT');
  assert.equal((await response<Template>(await f.request(f.member, scoped), 200)).configured, false);

  await f.configureSmtp();
  const inbox = await f.recipient(f.member, {...defaultMailPreferences,timing:'immediate'});
  const campus = await f.issue('Подготовить вечернюю погрузку');
  const dock = await response<{key:string}>(await f.request(f.admin, '/projects/' + another.id + '/issues', 'POST',
    {title:'Подготовить груз у причала',assigneeId:f.member.id}), 201);
  const delivered = await eventually(async () => {
    const messages = await readMailbox(inbox);
    return messages.length === 2 ? messages : undefined;
  }, 'Expected a notification from each project');
  assert.match(delivered.find(message => message.subject?.includes(campus.key))?.subject ?? '', /^Новая задача · /);
  assert.match(delivered.find(message => message.subject?.includes(dock.key))?.subject ?? '', /^Новая задача склада · /);
  const reset = await response<Template>(await f.request(f.member, projectEvent, 'PUT', {version:2,template:null}), 200);
  assert.equal(reset.version, 3);
  assert.equal(reset.configured, false);
});

test('HTML template retains safe markup and strips active content and attributes', async t => {
  const f = await mailFixture(t);
  const template = {...customized, html: '<p onclick="evil()"><strong>Смена</strong><br>Погрузка</p>' +
    '<img src="https://taskcup.example.test/pixel"><svg><style>evil()</style></svg>' +
    '<script>evil()</script><a href="java&#x73;cript:evil()">Подробности</a>' +
    '<p><em>До {{content}} после</em></p>'};
  const preview = await response<{html:string}>(await f.request(f.admin, path + '/preview', 'POST', {template}), 200);
  assert.match(preview.html, /<p><strong>Смена<\/strong><br>Погрузка<\/p>/);
  assert.match(preview.html, /<em>До <\/em>/);
  assert.match(preview.html, /<em> после<\/em>/);
  assert.match(preview.html, /Сверить документы|Review shipment documents/);
  assert.doesNotMatch(preview.html, /onclick=|evil\(\)|<svg|<script|\/pixel|javascript:/i);
  for (const html of ['<span title="{{content}}">Пусто</span>', '<script>{{content}}</script>'])
    await rejected(await f.request(f.admin,path + '/preview','POST',{template:{...customized,html}}),400,'INVALID_INPUT');
});

test('Spanish mail previews and delivers the Spanish notification template', async t => {
  const f = await mailFixture(t);
  const spanishPath = '/admin/mail/templates/notification/es';
  const template = {...customized, subject:'Logística · {{subject}}'};
  const preview = await response<{html:string; subject:string}>(await f.request(
    f.admin, spanishPath + '/preview', 'POST', {template},
  ), 200);
  assert.match(preview.subject, /Revisar los documentos del envío/);
  assert.match(preview.html, /<html lang="es"/);
  assert.match(preview.html, /Abrir incidencia/);

  await response(await f.request(f.admin, spanishPath, 'PUT', {version:1, template}), 200);
  const inbox = await f.recipient(f.member, {...defaultMailPreferences, format:'html', timing:'immediate'});
  await response(await f.request(f.member, '/profile', 'PATCH', {language:'es'}), 200);
  await f.configureSmtp();
  const issue = await f.issue('Comprobar el inventario');
  const message = await eventually(async () => (await readMailbox(inbox)).find(mail => mail.subject?.includes(issue.key)),
    'Expected the Spanish notification');
  assert.match(message.subject ?? '', /^Logística · /);
  assert.match(message.text ?? '', /Configuración de notificaciones/);
});
