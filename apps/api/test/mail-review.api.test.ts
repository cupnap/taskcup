import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:tls';
import { test } from 'node:test';
import { defaultMailPreferences, type Issue } from '@taskcup/shared';
import { MailRetention } from '../src/modules/mail/retention';
import { createGreenmailAccount, readMailbox } from './fixtures/greenmail';
import { eventually, mailFixture } from './fixtures/mail-test';
import { rejected, response } from './issues-fixture';

test('Expired jobs expose a safe failure, queue permissions and acknowledged audited retries', async t => {
  const f = await mailFixture(t);
  const {rows: [old]} = await f.db.pool.query<{id: string}>(`
    INSERT INTO mail_delivery(user_id,state,created_at) VALUES($1,'retry',now()-interval '8 days') RETURNING id`, [f.member.id]);
  await new MailRetention(f.db).purge();
  const {rows: [job]} = await f.db.pool.query('SELECT to_jsonb(d) AS job FROM mail_delivery d WHERE id=$1', [old!.id]);
  assert.equal(job!.job.last_error, 'MAIL_QUEUE_EXPIRED', 'Expired queue jobs need a visible reason');
  const {rows: [uncertain]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO mail_delivery(user_id,state) VALUES($1,'uncertain') RETURNING id", [f.member.id]);
  const path = '/admin/mail/queue';
  await rejected(await f.request(f.member, path), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, path + '?state=broken'), 400, 'INVALID_INPUT');
  const listing = await response<{items: {id: string; lastError: string}[]}>(await f.request(f.admin, path + '?state=failed'), 200);
  assert.deepEqual(listing.items.map(x => [x.id,x.lastError]), [[old!.id,'MAIL_QUEUE_EXPIRED']]);
  assert.deepEqual(await response(await f.request(f.admin, path + '/status'), 200), {failed: 2, smtpError: null, retryAt: null});
  await f.configureSmtp();
  await rejected(await f.request(f.admin, path + '/' + uncertain!.id + '/retry', 'POST', {}), 409, 'MAIL_DUPLICATE_RISK');
  await rejected(await f.request(f.admin, path + '/' + randomUUID() + '/retry', 'POST', {}), 404, 'NOT_FOUND');
  assert.deepEqual(await response(await f.request(f.admin, path + '/retry', 'POST', {}), 200), {retried: 1});
  assert.deepEqual(await response(await f.request(f.admin, path + '/' + uncertain!.id + '/retry', 'POST', {allowDuplicate: true}), 200), {retried: 1});
  const {rows: audit} = await f.db.pool.query("SELECT route FROM audit_entries WHERE route LIKE '/admin/mail/queue%/retry' AND outcome='success'");
  assert.equal(audit.length, 2);
});

test('Create and four edits spanning 60 seconds use the fixed two-minute delivery window', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const recipient = await f.recipient(f.member);
  const issue = await f.issue('Проверка заявки на доставку');
  await eventually(async () => (await f.queue(issue.id)).find(job => job.count === 1), 'create was not queued');
  const payload = {projectId: f.main.id, issueId: issue.id, actorId: f.viewer.id, fields: ['title']};
  await f.db.pool.query(`INSERT INTO outbox_events(type,payload,created_at)
    SELECT 'issue.updated',$2::jsonb,d.first_event_at+seconds*interval '1 second'
    FROM mail_delivery d CROSS JOIN unnest(ARRAY[5,12,24,60]) AS seconds WHERE d.issue_id=$1`, [issue.id, payload]);
  const queued = await eventually(async () => {
    const rows = await f.queue(issue.id);
    return rows.reduce((sum,row) => sum + row.count,0) === 5 ? rows : undefined;
  }, 'edits were not queued');
  const {rows} = await f.db.pool.query(`SELECT extract(epoch FROM (available_at-first_event_at))::int AS wait
    FROM mail_delivery WHERE issue_id=$1`, [issue.id]);
  assert.deepEqual(rows, [{wait: 120}]);
  assert.deepEqual(queued.map(row => row.count), [5]);
  assert.equal((await readMailbox(recipient)).length, 0);
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE issue_id=$1', [issue.id]);
  await eventually(async () => (await readMailbox(recipient))[0], 'group was not sent');
  assert.equal((await readMailbox(recipient)).length, 1);
});

test('Mail shows author, creation description, visible comment and before/after fields; hides private references and deleted comments', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const recipient = await f.recipient(f.member);
  const {rows:[epic]} = await f.db.pool.query<{id:string}>('SELECT id FROM issue_types WHERE project_id=$1 AND epic', [f.main.id]);
  const hidden = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Закрытый подрядчик',typeId:epic!.id}),201);
  const level = await response<{id:string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST',
    {name:'Руководители склада', principals:['role:admin']}),201);
  await response(await f.request(f.admin, '/issues/' + hidden.key + '/security', 'PUT', {levelId: level.id}),204);
  const description = 'Пропуск нужен для вечерней смены. ' + 'Длинное пояснение по приёмке. '.repeat(100) + 'ХВОСТ-ОПИСАНИЯ';
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST',
    {title:'Склад Восточный', description, assigneeId:f.member.id}),201);
  const path = '/issues/' + issue.key;
  const {rows:[internal]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO customfield_definitions(owner_project_id,name,kind) VALUES($1,'Бюджет закупки','text') RETURNING id`, [f.main.id]);
  await response(await f.request(f.admin, path, 'PATCH', {title:'Склад Восточный №2', parentId:hidden.id,
    extensions:{customFields:{[internal!.id]:'Внутренняя смета 9000'}}}),200);
  const comment = await response<{id:string}>(await f.request(f.admin, path + '/comments', 'POST', {body:'Уточнила номер ворот.'}),201);
  const deleted = await response<{id:string}>(await f.request(f.admin, path + '/comments', 'POST', {body:'Текст удалённого комментария'}),201);
  await response(await f.request(f.admin, path + '/comments/' + deleted.id,'DELETE'),204);
  await eventually(async () => (await f.queue(issue.id)).some(x => x.count >= 3) || undefined, 'details were not queued');
  await f.db.pool.query('UPDATE customfield_definitions SET type_ids=ARRAY[$2::uuid] WHERE id=$1',[internal!.id,epic!.id]);
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE issue_id=$1', [issue.id]);
  const mail = await eventually(async () => (await readMailbox(recipient))[0], 'details were not sent');
  for (const body of [mail.text!, String(mail.html)]) {
    for (const expected of ['Архивариус Декораций', 'Пропуск нужен для вечерней смены', 'Склад Восточный → Склад Восточный №2',
      'Уточнила номер ворот.', '#comment-' + comment.id, 'Read more']) assert.ok(body.includes(expected), expected);
    for (const hiddenText of [hidden.key, hidden.title, 'Parent issue', 'Бюджет закупки', 'Внутренняя смета',
      'Текст удалённого комментария', 'ХВОСТ-ОПИСАНИЯ'])
      assert.ok(!body.includes(hiddenText), hiddenText);
  }
});

test('SMTP 535 opens one cluster-wide incident and spaces AUTH probes across a thirty-minute outage', async t => {
  const f = await mailFixture(t);
  let auths = 0;
  const server = createServer({cert: readFileSync('/certs/server.pem'), key: readFileSync('/certs/server.key')}, socket => {
    socket.on('error', () => undefined);
    socket.write('220 test SMTP\r\n');
    let buffer = '';
    socket.on('data', data => {
      buffer += data.toString();
      for (let boundary = buffer.indexOf('\r\n'); boundary >= 0; boundary = buffer.indexOf('\r\n')) {
        const command = buffer.slice(0,boundary);
        buffer = buffer.slice(boundary + 2);
        if (command.startsWith('EHLO')) socket.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (command.startsWith('AUTH')) { auths++; socket.write('535 private server detail\r\n'); }
      }
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  await response(await f.request(f.admin, '/admin/mail/smtp', 'PUT', {
    host:'127.0.0.1', port:(server.address() as {port:number}).port, security:'tls',
    username:'user', password:'wrong', from:'alerts@taskcup.test',
  }),200);
  await f.db.pool.query('INSERT INTO mail_delivery(user_id) SELECT $1 FROM generate_series(1,40)', [f.member.id]);
  const pause = async () => {
    const {rows: [row]} = await f.db.pool.query<{seconds:number}>(`
      SELECT extract(epoch FROM (retry_after-clock_timestamp()))::int AS seconds
      FROM mail_smtp WHERE retry_after>clock_timestamp()`);
    return row?.seconds;
  };
  let elapsed = 0;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const wait = await eventually(pause, 'SMTP did not publish its backoff');
    assert.equal(auths, attempt);
    assert.ok(wait >= 119, 'Permanent AUTH failures require a multi-minute backoff');
    elapsed += wait;
    if (elapsed >= 1800) break;
    await f.db.pool.query("UPDATE mail_smtp SET retry_after=clock_timestamp()-interval '1 second'");
    await f.db.pool.query("UPDATE mail_delivery SET available_at=clock_timestamp() WHERE state='retry'");
  }
  assert.ok(elapsed >= 1800);
  const status = await response<{smtpError:string; failed:number}>(await f.request(f.admin, '/admin/mail/queue/status'),200);
  assert.equal(status.smtpError, 'SMTP_AUTH');
  assert.equal(status.failed,40);
  const listing = await response(await f.request(f.admin,'/admin/mail/queue'),200);
  assert.ok(!JSON.stringify(listing).includes('private server detail'));
  assert.ok(JSON.stringify(listing).includes('SMTP_AUTH'));
  const notices = await response<{items: {systemNotice?: string}[]}>(await f.request(f.admin, '/notifications'),200);
  assert.deepEqual(notices.items.map(item => item.systemNotice), ['mail.smtp.paused']);
  assert.deepEqual(await response(await f.request(f.member,'/notifications'),200),{items:[],nextCursor:null});
  t.diagnostic(`${auths} AUTH attempts across ${elapsed} simulated seconds`);
});

test('Verification through GreenMail is discarded on address changes, expiry and five attempts', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const a = await createGreenmailAccount();
  const b = await createGreenmailAccount();
  const change = (email:string) => f.db.pool.query('UPDATE users SET email=$2 WHERE id=$1', [f.member.id,email]);
  const status = async (verified:boolean) =>
    assert.deepEqual(await response(await f.request(f.member,'/mail/verification'),200), {verified});
  const confirm = (code:string) => f.request(f.member,'/mail/verification/confirm','POST',{code});
  const request = async (box:typeof a, count:number) => {
    await response(await f.request(f.member,'/mail/verification/request','POST',{}),202);
    const message = await eventually(async () => (await readMailbox(box))[count - 1], 'Verification code was not delivered');
    return /\b\d{8}\b/.exec(message.text ?? '')![0];
  };
  await change(a.email);
  await response(await confirm(await request(a,1)),204);
  await status(true);
  await change(b.email);
  await status(false);
  await change(a.email);
  await status(false);
  const stale = await request(a,2);
  await change(b.email);
  await change(a.email);
  await rejected(await confirm(stale),400,'MAIL_VERIFICATION_CODE');
  const limited = await request(a,3);
  for (let attempt = 0; attempt < 5; attempt++)
    await rejected(await confirm(limited === '00000000' ? '11111111' : '00000000'),400,'MAIL_VERIFICATION_CODE');
  await rejected(await confirm(limited),400,'MAIL_VERIFICATION_CODE');
  await f.db.pool.query("UPDATE mail_verification_challenges SET created_at=now()-interval '1 minute'");
  const expired = await request(a,4);
  await f.db.pool.query("UPDATE mail_verification_challenges SET expires_at=now()-interval '1 second'");
  await rejected(await confirm(expired),400,'MAIL_VERIFICATION_CODE');
  await status(false);
});

test('RFC 8058 HTTPS unsubscribe headers and configured mailbox appear through GreenMail with DKIM off', async t => {
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member);
  await response(await f.request(f.admin,'/admin/mail/smtp','PUT',{
    host:'greenmail', port:3465, security:'tls', username:f.smtp.login, password:f.smtp.password, from:f.smtp.email,
    unsubscribeAddress:'requests+unsubscribe@taskcup.test',
  }),200);
  const issue = await f.issue('Отписка от почтовых уведомлений');
  process.env.APP_ORIGIN = 'https://taskcup.test';
  await eventually(async () => (await f.queue(issue.id))[0], 'notification was not queued');
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE issue_id=$1', [issue.id]);
  const mail = await eventually(async () => (await readMailbox(inbox))[0], 'notification was not sent');
  const unsubscribe = mail.headerLines.find(header => header.key === 'list-unsubscribe')?.line ?? '';
  const oneClick = mail.headerLines.find(header => header.key === 'list-unsubscribe-post')?.line ?? '';
  assert.match(oneClick, /^List-Unsubscribe-Post:\s+List-Unsubscribe=One-Click$/i);
  const link = /<(https:\/\/taskcup.test(\/api\/mail\/unsubscribe\/[^>]+))>/.exec(unsubscribe);
  assert.ok(link);
  assert.match(unsubscribe, /mailto:requests%2Bunsubscribe@taskcup.test\?subject=unsubscribe/);
  await response(await fetch(f.base.replace(/\/api$/, '') + link[2], {
    method:'POST', headers:{'content-type':'application/x-www-form-urlencoded'}, body:'List-Unsubscribe=One-Click',
  }),204);
  assert.equal((await response<{enabled:boolean}>(await f.request(f.member,'/mail/preferences'),200)).enabled,false);
});

test('Digest delivery row is immutable as later events are added', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  await f.recipient(f.member, {...defaultMailPreferences, digest:'daily'});
  const issue = await f.issue('Объединённый отчёт о приёмке');
  const digest = () => f.db.pool.query<{id:string; version:string}>(
    'SELECT id,xmin::text AS version FROM mail_delivery WHERE user_id=$1 AND digest',[f.member.id]);
  const first = await eventually(async () => (await digest()).rows[0], 'digest missing');
  const title = 'Проверены накладные за четверг';
  await response(await f.request(f.admin,'/issues/' + issue.key,'PATCH',{title}),200);
  await eventually(async () => {
    const {rowCount} = await f.db.pool.query(`SELECT 1 FROM mail_source_events m JOIN outbox_events o ON o.id=m.event_id
      WHERE o.type='issue.updated' AND o.payload->>'issueId'=$1`,[issue.id]);
    return rowCount ? true : undefined;
  }, 'later event was not handled');
  assert.deepEqual((await digest()).rows, [first], 'Enqueue must append an item without rewriting the digest row');
});

test('Queue masks the issue key from SMTP operators without access to the issue', async t => {
  const f = await mailFixture(t);
  const issue = await f.issue('Ограниченный заказ для подразделения закупок');
  const {rows:[security]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрытые закупки',ARRAY['user:'||$2]) RETURNING id`,
  [f.main.id,f.viewer.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[issue.id,security!.id]);
  await rejected(await f.request(f.admin,'/issues/' + issue.key),404,'NOT_FOUND');
  await f.db.pool.query("INSERT INTO mail_delivery(user_id,issue_id,state) VALUES($1,$2,'failed')",[f.member.id,issue.id]);
  const result = await response<{items: {issueKey:string|null; kind:string}[]}>(await f.request(f.admin,'/admin/mail/queue?state=failed'),200);
  assert.deepEqual(result.items.map(({issueKey,kind}) => ({issueKey,kind})),[{issueKey:null,kind:'notification'}]);
});
