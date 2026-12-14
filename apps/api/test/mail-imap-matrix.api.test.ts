import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ImapFlow } from 'imapflow';
import { createApp } from '../src/bootstrap';
import { SchedulerLeadership } from '../src/core/scheduler-leadership';
import { response } from './issues-fixture';
import { createGreenmailAccount, greenmailHost, greenmailImapPort, readMailbox, sendGreenmail, type GreenmailAccount } from './fixtures/greenmail';
import { eventually, mailFixture, pollInbox } from './fixtures/mail-test';

type LogRow = {code: string};

function incoming(box: GreenmailAccount) {
  return {
    host: greenmailHost, port: greenmailImapPort, address: box.email, username: box.login, password: box.password,
    folder: 'INBOX', intervalSeconds: 15, enabled: true, createIssue: true,
  };
}

for (const failure of ['IMAP_CONNECTION', 'IMAP_AUTH'] as const) {
  test(failure + ' is journaled once and the IMAP poller waits before retrying', async t => {
    const f = await mailFixture(t);
    const box = await createGreenmailAccount();
    const settings = {...incoming(box), ...(failure === 'IMAP_CONNECTION'
      ? {port: 3994}
      : {password: 'invalid-' + randomUUID()})};
    const path = '/projects/' + f.main.id + '/mail/handlers';
    const {id} = await response<{id: string}>(await f.request(f.admin, path, 'POST', settings), 201);
    const journal = () => f.request(f.admin, path + '/' + id + '/log').then(res => response<{items: LogRow[]}>(res, 200));
    const error = await eventually(async () => (await journal()).items.find(row => row.code === failure),
      'Poller never reported ' + failure);
    assert.ok(!JSON.stringify(error).includes(settings.password));

    const {rows: [handler]} = await f.db.pool.query<{untilRetry: number}>(
      'SELECT extract(epoch FROM next_poll_at-clock_timestamp())::float8 AS "untilRetry" FROM mail_inbox_handlers WHERE id=$1', [id],
    );
    assert.ok(handler && handler.untilRetry > 10, 'A failed poll must be spaced by the configured interval or backoff');
    await delay(1700);
    assert.equal((await journal()).items.filter(row => row.code === failure).length, 1);
    const issue = await f.issue('Загрузка продолжилась, хотя почта склада недоступна');
    assert.equal((await f.request(f.member, '/issues/' + issue.key)).status, 200);
  });
}

test('Two Taskcup replicas poll a shared GreenMail mailbox and create one task for one Message-ID', async t => {
  const f = await mailFixture(t);
  const inbox = await createGreenmailAccount();
  const sender = await createGreenmailAccount();
  await f.db.pool.query("UPDATE users SET email=$2,password_hash='verified-fixture' WHERE id=$1", [f.member.id, sender.email]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)', [f.member.id, sender.email]);
  const messageId = '<' + randomUUID() + '@taskcup.test>';
  const title = 'Комплект поставки с повреждённой пломбой';
  const body = 'Изолируйте паллету у приёмочного шлюза № 4.';
  await sendGreenmail(sender, {to: inbox.email, messageId, subject: title, text: body});
  assert.deepEqual((await readMailbox(inbox)).map(message => message.messageId), [messageId]);

  const replica = await createApp();
  try {
    await replica.listen(0, '127.0.0.1');
    assert.equal((await fetch((await replica.getUrl()) + '/api/health')).status, 200);

    const path = '/projects/' + f.main.id + '/mail/handlers';
    const {id} = await response<{id: string}>(await f.request(f.admin, path, 'POST', {
      ...incoming(inbox), successFolder: 'Processed',
    }), 201);
    const journal = async () => response<{items: LogRow[]}>(await f.request(f.admin, path + '/' + id + '/log'), 200);
    await eventually(async () => (await journal()).items.find(row => row.code === 'MAIL_CREATED'),
      'Neither active replica consumed the message');
    const processed = await eventually(async () => {
      const messages = await readMailbox(inbox, 'Processed').catch(() => []);
      return messages.length ? messages : undefined;
    }, 'Successfully processed mail was not filed');
    assert.deepEqual(processed.map(message => message.messageId), [messageId]);
    assert.deepEqual(await readMailbox(inbox), []);

    await pollInbox(f.db.pool, id);
    await delay(1700);
    const {rows} = await f.db.pool.query(
      'SELECT title,description,author_id FROM issues WHERE project_id=$1 AND deleted_at IS NULL', [f.main.id],
    );
    assert.deepEqual(rows, [{title, description: body, author_id: f.member.id}]);
    assert.equal((await journal()).items.filter(row => row.code === 'MAIL_CREATED').length, 1);
  } finally {
    await replica.close();
  }
});

test('IMAP disposition holds the scheduler fence until GreenMail finishes moving the message', async t => {
  const f = await mailFixture(t);
  const inbox = await createGreenmailAccount();
  const sender = await createGreenmailAccount();
  await f.db.pool.query("UPDATE users SET email=$2,password_hash='verified-fixture' WHERE id=$1", [f.member.id, sender.email]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)', [f.member.id, sender.email]);
  const messageId = '<' + randomUUID() + '@taskcup.test>';
  const title = 'Расхождение при приёмке возвратной тары';
  await sendGreenmail(sender, {to: inbox.email, messageId, subject: title, text: 'Пересчитайте контейнеры в зоне разгрузки № 8.'});

  const folder = 'Processed-' + randomUUID();
  let continueMove!: () => void;
  const pausedMove = new Promise<void>(resolve => { continueMove = resolve; });
  let moving = false;
  const move = ImapFlow.prototype.messageMove;
  t.mock.method(ImapFlow.prototype, 'messageMove', async function (this: ImapFlow, ...args: Parameters<typeof move>) {
    if (args[1] === folder) {
      moving = true;
      await pausedMove;
    }
    return move.apply(this, args);
  });

  const contenderId = randomUUID();
  const contender = new SchedulerLeadership({id: contenderId});
  const shutdown = new AbortController();
  const tryClaim = () => contender.tryRun('mail.incoming', shutdown.signal, async () => true);
  const path = '/projects/' + f.main.id + '/mail/handlers';
  try {
    await response(await f.request(f.admin, path, 'POST', {...incoming(inbox), successFolder: folder}), 201);
    await eventually(async () => moving || undefined, 'The IMAP disposition did not start');
    await f.db.pool.query("UPDATE scheduler_leases SET expires_at=clock_timestamp() WHERE name='mail.incoming'");
    assert.equal(await tryClaim(), undefined, 'A contender acquired the scheduler during an in-flight IMAP disposition');
    continueMove();
    assert.equal(await eventually(tryClaim, 'The contender did not acquire the expired lease after IMAP finished'), true);
    const {rows:[owner]} = await f.db.pool.query("SELECT node_id,generation FROM scheduler_leases WHERE name='mail.incoming'");
    assert.deepEqual(owner, {node_id: contenderId, generation: '2'});
    assert.deepEqual((await readMailbox(inbox, folder)).map(message => message.messageId), [messageId]);
    assert.deepEqual(await readMailbox(inbox), []);
    const {rows} = await f.db.pool.query('SELECT title FROM issues WHERE project_id=$1', [f.main.id]);
    assert.deepEqual(rows, [{title}]);
  } finally {
    continueMove();
    shutdown.abort();
    await contender.onApplicationShutdown();
  }
});
