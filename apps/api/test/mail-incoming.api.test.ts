import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { ComponentTransfer, Issue, MailHandlerView, WorkflowScheme } from '@taskcup/shared';
import { IncomingMessages, type InboxLease } from '../src/modules/mail/incoming/messages';
import { rejected, issueFixture, response } from './issues-fixture';
import { createGreenmailAccount, greenmailHost, greenmailImapPort, withMailbox } from './fixtures/greenmail';
import { eventually, pollInbox } from './fixtures/mail-test';
import {waitForComponentTransfer} from './fixtures/component-transfer';

async function setup(t: TestContext) {
  const previousAllowlist = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = greenmailHost;
  t.after(() => {
    if (previousAllowlist === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previousAllowlist;
  });
  const f = await issueFixture(t);
  const box = await createGreenmailAccount();
  const path = '/projects/' + f.main.id + '/mail/handlers';
  const settings = {host: greenmailHost, port: greenmailImapPort, address: box.email,
    username: box.login, password: box.password, enabled: true, createIssue: true, commentOnReply: true};
  return {f, path, box, settings};
}

test('mail handlers require project administration, have isolated IDs and audit no IMAP passwords', async t => {
  const {f, path, settings} = await setup(t);
  assert.deepEqual(await response(await f.request(f.admin, path), 200), {items: [], nextCursor: null});
  await rejected(await f.request(f.viewer, path), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, path, 'POST', {...settings, host: '169.254.169.254'}), 400, 'OUTBOUND_ADDRESS');
  await rejected(await f.request(f.admin, path, 'POST', {...settings, folder: 'INBOX', errorFolder: 'INBOX'}), 400, 'INVALID_INPUT');
  const saved = await response<{id: string; passwordConfigured: boolean}>(await f.request(f.admin, path, 'POST', settings), 201);
  assert.equal(saved.passwordConfigured, true);
  assert.ok(!JSON.stringify(saved).includes(settings.password));
  await rejected(await f.request(f.admin, path + '/broken/log'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path + '/' + randomUUID() + '/log'), 404, 'NOT_FOUND');
  const {rows} = await f.db.pool.query('SELECT action,object_id FROM audit_entries WHERE action=$1', ['mail.manage']);
  assert.deepEqual(rows, [{action:'mail.manage', object_id:saved.id}]);
});

test('IMAP rejects unverified, disabled and unauthorized senders, hidden or missing replies, forged tokens and mail loops', async t => {
  const {f, path, settings, box} = await setup(t);
  const handler = await response<{id:string}>(await f.request(f.admin, path, 'POST', settings), 201);
  await f.db.pool.query('UPDATE users SET password_hash=$1 WHERE id=ANY($2::uuid[])', ['test-identity', [f.admin.id, f.member.id, f.viewer.id, f.outsider.id]]);
  const {rows: addresses} = await f.db.pool.query<{id:string; email:string}>('SELECT id,email FROM users');
  const email = (id:string) => addresses.find(row => row.id === id)!.email;
  await f.db.pool.query(`INSERT INTO mail_verified_addresses (user_id,email,verified_at)
    SELECT id,email,clock_timestamp() FROM users WHERE id=ANY($1::uuid[])`, [[f.member.id, f.viewer.id, f.outsider.id]]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.outsider.id]);
  const open = await response<{id:string}>(await f.request(f.admin, f.list, 'POST', {title:'Открытая поставка'}),201);
  const hidden = await response<{id:string}>(await f.request(f.admin, f.list, 'POST', {title:'Закрытая поставка'}),201);
  const {rows:[level]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закупки',ARRAY['user:'||$2]) RETURNING id",
    [f.main.id, f.admin.id],
  );
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [hidden.id, level!.id]);
  const outbound = async (issueId: string) => {
    const {rows:[row]} = await f.db.pool.query<{id:string}>(
      "INSERT INTO mail_delivery(user_id,issue_id,state,completed_at) VALUES($1,$2,'sent',clock_timestamp()) RETURNING id",
      [f.member.id, issueId],
    );
    return '<taskcup.' + row!.id + '@taskcup.invalid>';
  };
  const openId = await outbound(open.id);
  const hiddenId = await outbound(hidden.id);
  const missingId = '<taskcup.' + randomUUID() + '@taskcup.invalid>';
  const invalidToken = box.email.replace('@', '+AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB@');
  const create = (from:string, subject:string, message:string, headers:string[] = [], to=box.email, id=randomUUID()) => Buffer.from([
    'From: <' + from + '>', 'To: <' + to + '>', 'Subject: ' + subject, 'Date: Wed, 11 Mar 2026 09:12:00 +0000',
    'Message-ID: <' + id + '@fixtures.example.test>', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8',
    ...headers, '', message,
  ].join('\r\n'));
  const dupId = randomUUID();
  const messages = [
    create('unknown@example.test','Unknown','Please check this order.'),
    create(email(f.admin.id),'Unverified','This email was never verified.'),
    create(email(f.outsider.id),'Disabled','The disabled identity still has a mailbox.'),
    create(email(f.viewer.id),'No create','Please accept this without the permission.'),
    create(email(f.viewer.id),'No comment','A read-only observer cannot comment.', ['In-Reply-To: '+openId]),
    create(email(f.member.id),'Hidden','Earlier message was forwarded.', ['In-Reply-To: '+hiddenId]),
    create(email(f.member.id),'Missing','This issue has disappeared.', ['In-Reply-To: '+missingId]),
    create(email(f.member.id),'Forged token','Valid original ID cannot bypass token validation.', ['In-Reply-To: '+openId], invalidToken),
    create(email(f.member.id),'Out of office','I am away this week.', ['Auto-Submitted: auto-replied','In-Reply-To: '+openId]),
    create(email(f.member.id),'Delivery failed','Unable to reach the recipient.', ['Return-Path: <>','In-Reply-To: '+openId]),
    create(email(f.member.id),'Failed authentication','Supposedly from a verified address.',
      ['Authentication-Results: receiver.example.test; dmarc=fail header.from=example.test']),
    create(email(f.member.id),'Подтверждение для открытой поставки','Сверила документы.\r\n\r\nOn Wed, Operations wrote:\r\n> Старая цитата.',
      ['References: '+openId]),
    create(email(f.member.id),'Новая поставка через IMAP','Вес сверили, накладная готова.', [], box.email, dupId),
    create(email(f.member.id),'Новая поставка через IMAP','Повтор после восстановления IMAP.', [], box.email, dupId),
  ];
  await withMailbox(box, async imap => {
    for (const message of messages) assert.ok(await imap.append('INBOX', message));
  });
  await pollInbox(f.db.pool, handler.id);
  const expected: Record<string, number> = {
    MAIL_SENDER:3, MAIL_FORBIDDEN:4, MAIL_REPLY_INVALID:1, MAIL_AUTOMATIC:2,
    MAIL_AUTHENTICATION:1, MAIL_COMMENTED:1, MAIL_CREATED:1, MAIL_DUPLICATE:1,
  };
  const end = Date.now() + 20_000;
  let journal: {code:string; senderAuthenticated?: boolean | null}[] = [];
  while (Date.now() < end) {
    ({items:journal} = await response<{items:typeof journal}>(await f.request(f.admin, path + '/' + handler.id + '/log'), 200));
    if (journal.filter(row => row.code.startsWith('MAIL_')).length >= messages.length) break;
    await delay(120);
  }
  const counts: Record<string,number> = {};
  for (const {code} of journal.filter(row => row.code.startsWith('MAIL_'))) counts[code] = (counts[code] ?? 0)+1;
  assert.deepEqual(counts, expected);
  assert.deepEqual(journal.filter(row => ['MAIL_CREATED','MAIL_COMMENTED'].includes(row.code))
    .map(row => row.senderAuthenticated), [false,false], 'Permissive acceptance must be flagged in the journal');
  assert.deepEqual((await f.db.pool.query('SELECT author_id,body,issue_id FROM issue_comments')).rows,
    [{author_id:f.member.id, body:'Сверила документы.', issue_id:open.id}]);
  assert.deepEqual((await f.db.pool.query("SELECT title,author_id FROM issues WHERE title LIKE '%IMAP%'")).rows,
    [{title:'Новая поставка через IMAP', author_id:f.member.id}]);
});

test('trusted IMAP fallback assigns component and retains inline image, with sender and attachment limits', async t => {
  const previousLimit = process.env.ATTACHMENTS_MAX_BYTES;
  process.env.ATTACHMENTS_MAX_BYTES = '128';
  t.after(() => {
    if (previousLimit === undefined) delete process.env.ATTACHMENTS_MAX_BYTES;
    else process.env.ATTACHMENTS_MAX_BYTES = previousLimit;
  });
  const {f, path, settings, box} = await setup(t);
  const {rows:[bot]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO users(name,email,service_account,language) VALUES('Почта поставок','bot@example.test',true,'ru') RETURNING id",
  );
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [f.main.id,bot!.id]);
  const choice = randomUUID();
  const {rows:[field]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO customfield_definitions(owner_project_id,name,kind,options) VALUES($1,'Компонент','select',$2) RETURNING id",
    [f.main.id, JSON.stringify([{id:choice,name:'Логистика'}])],
  );
  const options = await response<{types:{id:string}[]; components:{id:string; name:string}[]; serviceAccounts:{id:string}[]}>(
    await f.request(f.admin, path + '/options'), 200);
  assert.deepEqual(options.serviceAccounts.map(account => account.id), [bot!.id]);
  const component = options.components.find(item => item.name === 'Логистика');
  assert.ok(component);
  const handler = await response<{id:string}>(
    await f.request(f.admin, path, 'POST', {...settings, successFolder:'Taskcup Done', issueTypeId:options.types[0]!.id,
      componentId:component.id, serviceAccountId:bot!.id, unknownSender:'serviceAccount', senderLimitPerHour:1,
      requireAuthentication:true, authservId:'receiver.example.test'}), 201,
  );
  const email = (origin:string, spf:string, attachment:Buffer, subject:string) => Buffer.from([
    'From: <' + origin + '>', 'To: <' + box.email + '>', 'Subject: ' + subject,
    'Message-ID: <' + randomUUID() + '@fixtures.example.test>', 'MIME-Version: 1.0',
    'Authentication-Results: receiver.example.test (incoming MX); spf=pass smtp.mailfrom=' + spf,
    'Content-Type: multipart/related; boundary="related-test"', '',
    '--related-test', 'Content-Type: text/html; charset=utf-8', '',
    '<p>Склад подтвердил получение.</p><img src="cid:scan@example.test">',
    '--related-test', 'Content-Type: image/gif', 'Content-Disposition: inline; filename="scan.gif"',
    'Content-Transfer-Encoding: base64', 'Content-ID: <scan@example.test>', '', attachment.toString('base64'),
    '--related-test--', '',
  ].join('\r\n'));
  const gif = Buffer.from('R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=', 'base64');
  const mail = [
    email('supplier@example.test','other.test',gif,'Неподтверждённый домен'),
    email('supplier@example.test','supplier@example.test',gif,'Поступление партии'),
    email('supplier@example.test','supplier@example.test',gif,'Попытка сверх лимита'),
    email('other@example.test','other@example.test',Buffer.alloc(129),'Вложение выше лимита'),
  ];
  await withMailbox(box, async imap => {
    for (const message of mail) assert.ok(await imap.append('INBOX', message));
  });
  await pollInbox(f.db.pool, handler.id);
  const latest = Date.now() + 20_000;
  let outcomes: string[] = [];
  while (Date.now() < latest) {
    const page = await response<{items:{code:string}[]}>(await f.request(f.admin, path + '/' + handler.id + '/log'), 200);
    outcomes = page.items.map(row => row.code).filter(code => code.startsWith('MAIL_'));
    if (outcomes.length === mail.length + 1) break;
    await delay(120);
  }
  assert.deepEqual(outcomes.sort(), ['MAIL_ATTACHMENT_TOO_LARGE','MAIL_AUTHENTICATION','MAIL_CREATED','MAIL_CREATED','MAIL_RATE_LIMIT']);
  const {rows:[issue, skipped]} = await f.db.pool.query<{id:string; author_id:string; title:string; description:string}>(
    'SELECT id,author_id,title,description FROM issues ORDER BY number',
  );
  assert.equal(skipped?.title, 'Вложение выше лимита');
  assert.match(skipped.description, /Вложения не сохранены: превышен размер файла.*scan\.gif/);
  assert.deepEqual(issue, {id:issue!.id, author_id:bot!.id, title:'Поступление партии', description:'Склад подтвердил получение.'});
  const {rows:[issueKey]} = await f.db.pool.query<{key:string}>(
    "SELECT p.key || '-' || i.number AS key FROM issues i JOIN projects p ON p.id=i.project_id WHERE i.id=$1", [issue!.id],
  );
  const detail = await response<{extensions:{mailAuthorEmail:string; customFields:Record<string,string>}}>(
    await f.request(f.admin, '/issues/' + issueKey!.key), 200,
  );
  assert.equal(detail.extensions.mailAuthorEmail, 'supplier@example.test');
  assert.equal(detail.extensions.customFields[field!.id], choice);
  assert.deepEqual((await f.db.pool.query('SELECT name,preview,content_type,author_id FROM issue_attachments')).rows,
    [{name:'scan.gif', preview:true, content_type:'image/gif', author_id:bot!.id}]);
  await withMailbox(box, async imap => {
    assert.equal((await imap.mailboxOpen('Taskcup Done')).exists, 2);
    assert.equal((await imap.mailboxOpen('Taskcup Errors')).exists, 2);
  });
});

test('incoming mail creates a hidden issue with its attachment for a reporter excluded from the default level', async t => {
  const {f, path, settings, box} = await setup(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const level = {id: randomUUID(), name: 'Расследуют администраторы', principals: ['role:admin']};
  const scheme = await response<{id: string}>(await f.request(f.admin, '/admin/issue-security-schemes', 'POST', {
    name: 'Ограниченная почта склада', description: '', levels: [level], defaultLevelId: level.id,
  }), 201);
  const attached = await response<{defaultLevelId: string}>(await f.request(f.admin,
    '/projects/' + f.main.id + '/permission-levels/scheme', 'PUT', {schemeId: scheme.id}), 200);
  await f.db.pool.query("UPDATE users SET password_hash='verified-fixture' WHERE id=$1", [f.member.id]);
  const {rows: [sender]} = await f.db.pool.query<{email: string}>(
    'INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1 RETURNING email', [f.member.id]);
  const handler = await response<{id: string}>(await f.request(f.admin, path, 'POST', settings), 201);
  await withMailbox(box, async imap => assert.ok(await imap.append('INBOX', Buffer.from([
    'From: ' + sender!.email, 'To: ' + box.email, 'Subject: Расхождения IMAP',
    'Message-ID: <' + randomUUID() + '@fixtures.example.test>', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="hidden-test"', '',
    '--hidden-test', 'Content-Type: text/plain; charset=utf-8', '', 'Пересчитать пломбы.',
    '--hidden-test', 'Content-Type: text/plain', 'Content-Disposition: attachment; filename="packing.txt"', '', '42 pallets',
    '--hidden-test--', '',
  ].join('\r\n')))));
  await pollInbox(f.db.pool, handler.id);
  const entry = await eventually(async () => {
    const page = await response<{items: {code: string; issueId: string | null}[]}>(
      await f.request(f.admin, path + '/' + handler.id + '/log'), 200);
    return page.items.find(row => row.code.startsWith('MAIL_'));
  }, 'Incoming mail reached its final outcome');
  assert.equal(entry.code, 'MAIL_CREATED');
  assert.ok(entry.issueId);
  const {rows: [created]} = await f.db.pool.query<{number: number}>('SELECT number FROM issues WHERE id=$1', [entry.issueId]);
  const issuePath = '/issues/SHIP-' + created!.number;
  await rejected(await f.request(f.member, issuePath), 404, 'NOT_FOUND');
  const issue = await response<{id: string; authorId: string; description: string}>(await f.request(f.admin, issuePath), 200);
  assert.equal(issue.authorId, f.member.id);
  assert.equal(issue.description, 'Пересчитать пломбы.');
  assert.equal((await response<{levelId: string}>(await f.request(f.admin, issuePath + '/security'), 200)).levelId, attached.defaultLevelId);
  assert.deepEqual((await f.db.pool.query('SELECT name FROM issue_attachments WHERE issue_id=$1', [issue.id])).rows,
    [{name: 'packing.txt'}]);
});

test('incoming mail links native components and uses live defaults when a mailbox lease spans merge or archive', async t => {
  const {f, path, settings, box} = await setup(t);
  const {rows: [source, target, archived]} = await f.db.pool.query<{id: string; name: string}>(
    `INSERT INTO project_components(project_id,name,lead_id,default_assignee,archived)
       VALUES ($1,'Входящие поставки',$2,'componentLead',false),
         ($1,'Приёмка на складе',$3,'componentLead',false),
         ($1,'Старые маршруты',null,'unassigned',true)
       RETURNING id,name`, [f.main.id, f.admin.id, f.member.id],
  );
  const options = await response<{components:{id:string; name:string}[]}>(await f.request(f.admin, path+'/options'), 200);
  assert.deepEqual(options.components.map(item => item.id), [source!.id, target!.id]);
  await rejected(await f.request(f.admin, path, 'POST', {...settings, componentId: archived!.id}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, path, 'POST', {...settings, componentId: 'broken'}), 400, 'INVALID_INPUT');
  await f.db.pool.query("UPDATE users SET password_hash='verified-fixture' WHERE id=$1", [f.member.id]);
  const {rows: [sender]} = await f.db.pool.query<{email:string}>(
    'INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1 RETURNING email', [f.member.id],
  );
  const message = (title: string) => Buffer.from([
    'From: ' + sender!.email, 'To: ' + box.email, 'Subject: ' + title,
    'Message-ID: <' + randomUUID() + '@fixtures.example.test>', 'Content-Type: text/plain; charset=utf-8', '',
    'Принять партию и сверить накладную к началу смены.',
  ].join('\r\n'));
  const {passwordConfigured: _password, ...handler} = await response<MailHandlerView>(
    await f.request(f.admin, path, 'POST', {...settings, componentId: source!.id}), 201,
  );
  const found = async (title: string) => {
    const {rows: [issue]} = await f.db.pool.query<{id:string; assigneeId:string|null; componentId:string|null}>(
      `SELECT i.id,i.assignee_id AS "assigneeId",ic.component_id AS "componentId"
         FROM issues i LEFT JOIN issue_components ic ON ic.issue_id=i.id WHERE i.title=$1`, [title],
    );
    return issue;
  };
  const first = 'Занести новую партию в журнал';
  await withMailbox(box, async imap => assert.ok(await imap.append('INBOX', message(first))));
  await pollInbox(f.db.pool, handler.id);
  const firstIssue = await eventually(() => found(first), 'Mail did not create an issue');
  assert.equal(firstIssue.assigneeId, f.admin.id);
  assert.equal(firstIssue.componentId, source!.id);

  // Hold a lease with the original component in its snapshot while the admin changes the handler.
  const leaseId = randomUUID();
  const {rows: [version]} = await f.db.pool.query<{inbox_version:string}>(
    `UPDATE mail_inbox_handlers SET enabled=false,lease_id=$2,lease_until=clock_timestamp()+interval '1 minute'
       WHERE id=$1 RETURNING inbox_version`, [handler.id, leaseId],
  );
  const lease: InboxLease = {...handler, leaseId, inboxVersion: version!.inbox_version, uidValidity: '987',
    acknowledgedUid: '0', failures: 0, checkId: null};
  const componentPath = '/projects/' + f.main.id + '/components';
  const processor = f.app.get(IncomingMessages);
  const second = 'Исправить отметку о приёмке';
  const blocker = await f.db.pool.connect();
  let job: ComponentTransfer;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [firstIssue.id]);
    job = await response<ComponentTransfer>(
      await f.request(f.admin, componentPath + '/' + source!.id + '/merge', 'POST', {targetId: target!.id}), 202,
    );
    assert.equal(await processor.process(lease, {validity: '987', uid: 1}, message(second)), 'success');
    assert.equal((await found(second))?.componentId, target!.id);
    assert.equal((await found(second))?.assigneeId, f.member.id);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  await waitForComponentTransfer(f, componentPath, job.transferId);

  await response(await f.request(f.admin, componentPath + '/' + target!.id, 'PATCH', {archived: true}), 200);
  const third = 'Уточнить остатки по накладной';
  assert.equal(await processor.process({...lease, componentId: target!.id}, {validity: '987', uid: 2}, message(third)), 'success');
  assert.equal((await found(third))?.componentId, null);
  assert.equal((await found(third))?.assigneeId, null);
});

test('Long incoming description includes an omission notice and preserves the complete source as an EML attachment', async t => {
  const {f,path,box,settings} = await setup(t);
  const handler = await response<{id:string}>(await f.request(f.admin,path,'POST',settings),201);
  await f.db.pool.query("UPDATE users SET password_hash='test-identity' WHERE id=$1",[f.member.id]);
  const {rows:[person]} = await f.db.pool.query<{email:string}>(
    'INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1 RETURNING email',[f.member.id]);
  const source = Buffer.from([
    'From: ' + person!.email, 'To: ' + box.email, 'Subject: Long warehouse intake specification',
    'Message-ID: <' + randomUUID() + '@fixtures.example.test>', 'Content-Type: text/plain; charset=utf-8', '',
    'Принять на хранение и сверить накладные.\r\n'.repeat(650) + 'Полный оригинал в конце письма.',
  ].join('\r\n'));
  await withMailbox(box,async imap => assert.ok(await imap.append('INBOX',source)));
  await pollInbox(f.db.pool, handler.id);
  const deadline = Date.now() + 15_000;
  let found: {id:string; key:string; description:string} | undefined;
  do {
    ({rows:[found]} = await f.db.pool.query<NonNullable<typeof found>>(`SELECT i.id,p.key||'-'||i.number AS key,i.description
      FROM issues i JOIN projects p ON p.id=i.project_id WHERE title='Long warehouse intake specification'`));
    if (!found) await delay(100);
  } while (!found && Date.now() < deadline);
  assert.ok(found);
  assert.match(found.description,/original-message\.eml/);
  assert.ok(found.description.length <= 20_000);
  const {rows:[attachment]} = await f.db.pool.query<{id:string}>(
    "SELECT id FROM issue_attachments WHERE issue_id=$1 AND name='original-message.eml'",[found.id]);
  assert.ok(attachment);
  const downloaded = await f.request(f.member,'/issues/' + found.key + '/attachments/' + attachment.id);
  assert.equal(downloaded.status,200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),source);
});

test('incoming mail creates or comments without invoking a hidden transition', async t => {
  const {f, path, settings, box} = await setup(t);
  const handler = await response<{id: string}>(await f.request(f.admin, path, 'POST', settings), 201);
  const {rows: [sender]} = await f.db.pool.query<{email: string}>(
    "UPDATE users SET password_hash='test-identity' WHERE id=$1 RETURNING email", [f.member.id]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses (user_id,email) VALUES($1,$2)', [f.member.id, sender!.email]);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Открытая поставка'}), 201);
  const {rows: [row]} = await f.db.pool.query<{live: WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id]);
  const done = row!.live.statuses.find(status => status.category === 'done')!;
  const edge = row!.live.workflows[0]!.transitions.find(transition => transition.to === done.id)!;
  edge.name = 'Approve delivery';
  edge.conditions = [{kind: 'hidden'}];
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, row!.live]);
  const {rows: [sent]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO mail_delivery(user_id,issue_id,state,completed_at) VALUES($1,$2,'sent',clock_timestamp()) RETURNING id",
    [f.member.id, issue.id]);
  const create = (subject: string, headers: string[]) => Buffer.from([
    'From: <' + sender!.email + '>', 'To: <' + box.email + '>', 'Subject: ' + subject,
    'Message-ID: <' + randomUUID() + '@fixtures.example.test>', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8',
    'X-Taskcup-Status-Id: ' + done.id, ...headers, '',
    issue.key + ' #approve-delivery',
  ].join('\r\n'));
  await withMailbox(box, async imap => {
    assert.ok(await imap.append('INBOX', create('Reply to warehouse', ['In-Reply-To: <taskcup.' + sent!.id + '@taskcup.invalid>'])));
    assert.ok(await imap.append('INBOX', create('New warehouse delivery', [])));
  });
  await pollInbox(f.db.pool, handler.id);
  await eventually(async () => {
    const {items} = await response<{items: {code: string}[]}>(await f.request(f.admin, path + '/' + handler.id + '/log'), 200);
    return ['MAIL_COMMENTED', 'MAIL_CREATED'].every(code => items.some(item => item.code === code)) || undefined;
  }, 'mail reply and creation did not complete');
  const {rows} = await f.db.pool.query<{status_id: string}>('SELECT status_id FROM issues WHERE project_id=$1', [f.main.id]);
  assert.deepEqual(rows.map(row => row.status_id), [issue.statusId, issue.statusId]);
});
