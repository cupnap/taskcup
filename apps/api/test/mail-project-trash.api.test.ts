import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {MailHandlerView} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {IncomingMessages} from '../src/modules/mail/incoming/messages';
import {MailPoller} from '../src/modules/mail/incoming/poller';
import {createGreenmailAccount, greenmailHost, greenmailImapPort, readMailbox, withMailbox} from './fixtures/greenmail';
import {issueFixture, rejected, response} from './issues-fixture';

async function setup(t: TestContext) {
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = greenmailHost;
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
  });
  const f = await issueFixture(t, async () => {
    const app = await createApp();
    // Drive the production polling iteration at precise lifecycle boundaries.
    t.mock.method(app.get(MailPoller), 'onApplicationBootstrap', () => undefined);
    return app;
  });
  const operator = await f.user('Администратор площадки');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [operator.id]);
  await f.db.pool.query("UPDATE users SET password_hash='test-identity' WHERE id=$1", [f.member.id]);
  const {rows:[sender]} = await f.db.pool.query<{email:string}>(
    'INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1 RETURNING email', [f.member.id],
  );
  const box = await createGreenmailAccount();
  const project = '/projects/' + f.main.id;
  const handler = await response<MailHandlerView>(await f.request(f.admin, project + '/mail/handlers', 'POST', {
    host:greenmailHost, port:greenmailImapPort, address:box.email, username:box.login, password:box.password,
    enabled:true, createIssue:true, commentOnReply:true, successFolder:'Taskcup Processed',
  }), 201);
  const title = 'Заявка на приёмку груза после восстановления проекта';
  await withMailbox(box, async imap => assert.ok(await imap.append('INBOX', Buffer.from([
    'From: <' + sender!.email + '>', 'To: <' + box.email + '>', 'Subject: ' + title,
    'Date: Wed, 11 Mar 2026 09:12:00 +0000', 'Message-ID: <' + randomUUID() + '@fixtures.example.test>',
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '',
    'Прошу сверить накладные и принять груз до конца смены.',
  ].join('\r\n')))));
  const trash = () => f.request(operator, project + '/trash', 'POST', {}).then(res => response(res, 204));
  const restore = () => f.request(operator, project + '/trash', 'DELETE').then(res => response(res, 204));
  const poller = f.app.get(MailPoller);
  const tick = () => poller['tick'](new AbortController().signal);
  const journal = async () => (await f.db.pool.query<{code:string}>(
    "SELECT code FROM mail_inbox_logs WHERE handler_id=$1 AND kind='message' ORDER BY at,id", [handler.id],
  )).rows.map(row => row.code);
  const state = async () => (await f.db.pool.query<{lease_id:string|null; acknowledged_uid:string}>(
    'SELECT lease_id,acknowledged_uid FROM mail_inbox_handlers WHERE id=$1', [handler.id],
  )).rows[0];
  async function assertDelivered() {
    assert.equal(await tick(), 0, 'work after restore should request the next poll immediately');
    assert.deepEqual(await journal(), ['MAIL_CREATED']);
    assert.deepEqual((await f.db.pool.query('SELECT title,author_id FROM issues WHERE project_id=$1', [f.main.id])).rows,
      [{title,author_id:f.member.id}]);
    assert.equal((await readMailbox(box)).length, 0);
    assert.deepEqual((await readMailbox(box, 'Taskcup Processed')).map(mail => mail.subject), [title]);
  }
  return {f, project, box, title, trash, restore, tick, journal, state, assertDelivered};
}

test('the inbound mailbox remains untouched while the project is in the trash and resumes after restore', async t => {
  const {f,project,box,title,trash,restore,tick,journal,state,assertDelivered} = await setup(t);
  await rejected(await f.request(f.admin, project + '/trash', 'POST', {}), 403, 'FORBIDDEN');
  await trash();
  await rejected(await f.request(f.admin, project + '/mail/handlers'), 404, 'NOT_FOUND');
  assert.equal(await tick(), 'idle', 'a trashed project handler must not claim the mailbox');
  assert.deepEqual(await journal(), []);
  assert.deepEqual(await state(), {lease_id:null,acknowledged_uid:'0'});
  assert.deepEqual((await readMailbox(box)).map(mail => mail.subject), [title]);
  await restore();
  await assertDelivered();
});

for (const boundary of ['before receipt','after receipt'] as const) {
  test('trash during an inbound poll ' + boundary + ' suspends disposition until restore', async t => {
    const {f,box,title,trash,restore,tick,journal,state,assertDelivered} = await setup(t);
    const processor = f.app.get(IncomingMessages);
    const process = processor.process.bind(processor);
    const pause = t.mock.method(processor, 'process', async (...args: Parameters<IncomingMessages['process']>) => {
      if (boundary === 'before receipt') await trash();
      const result = await process(...args);
      if (boundary === 'after receipt') await trash();
      return result;
    });
    assert.equal(await tick(), 0);
    assert.equal(pause.mock.callCount(), 1, 'trash must happen with an in-flight message');
    pause.mock.restore();
    assert.deepEqual(await journal(), boundary === 'before receipt' ? [] : ['MAIL_CREATED']);
    assert.deepEqual(await state(), {lease_id:null,acknowledged_uid:'0'});
    assert.deepEqual((await readMailbox(box)).map(mail => mail.subject), [title]);
    await restore();
    await assertDelivered();
  });
}
