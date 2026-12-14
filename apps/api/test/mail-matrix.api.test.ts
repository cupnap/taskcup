import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createApp } from '../src/bootstrap';
import { response } from './issues-fixture';
import { readMailbox, type GreenmailAccount } from './fixtures/greenmail';
import { eventually, mailFixture } from './fixtures/mail-test';
import { smtpRelay } from './fixtures/smtp-relay';

async function acceptedWithoutDuplicates(inbox: GreenmailAccount, key: string) {
  const messages = await readMailbox(inbox);
  assert.equal(messages.length, 1);
  assert.match(messages[0]?.subject ?? '', new RegExp('^\\[' + key + '\\]'));
  assert.equal(messages[0]?.headers.get('auto-submitted'), 'auto-generated');
  return messages[0]!;
}

async function releaseGroup(f: Awaited<ReturnType<typeof mailFixture>>, issueId: string, count = 1) {
  await eventually(async () => (await f.queue(issueId)).find(job => job.count === count),
    'The complete group did not enter the queue');
  await f.db.pool.query("UPDATE mail_delivery SET available_at=statement_timestamp() WHERE issue_id=$1 AND state='queued'",[issueId]);
}

test('SMTP outage queues issue changes without impeding API or in-app notifications and retries one grouped message', async t => {
  const relay = await smtpRelay(t, 'unavailable');
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member);
  await f.configureSmtp('127.0.0.1', relay.port);
  const issue = await f.issue('Перенести сортировку на запасную линию');
  for (let edit = 1; edit <= 6; edit++) {
    await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {
      title: 'Склад Северный, партия ' + edit + ' ожидает маркировки',
    }), 200);
  }
  await releaseGroup(f,issue.id,7);
  await eventually(async () => {
    const rows = await f.queue(issue.id);
    return rows.some(row => row.state === 'retry') && rows.reduce((total, row) => total + row.count, 0) === 7
      ? rows : undefined;
  }, 'Mail changes were not retained while SMTP was unavailable');
  const notices = await response<{items: {issue: {key: string}; changes: {kind: string; count?: number}[]}[]}>(
    await f.request(f.member, '/notifications'), 200,
  );
  assert.equal(notices.items.length, 1);
  assert.equal(notices.items[0]?.issue.key, issue.key);
  assert.equal(notices.items[0]?.changes.find(change => change.kind === 'updated')?.count, 6);
  assert.deepEqual(await readMailbox(inbox), []);
  assert.ok(relay.stats().connections >= 1);

  relay.mode('healthy');
  const sent = await eventually(async () => {
    const rows = await f.queue(issue.id);
    return rows.length && rows.every(row => row.state === 'sent') ? rows : undefined;
  }, 'Queued mail did not drain after SMTP recovery');
  assert.equal(sent.length, 1, 'Repeated changes should have been grouped');
  const message = await acceptedWithoutDuplicates(inbox, issue.key);
  assert.match(String(message.text), new RegExp('/browse/' + issue.key));
  assert.equal(relay.stats().accepted, 1);
});

for (const change of ['permission revoked', 'mail disabled'] as const) {
  test('Queued mail is discarded if ' + change + ' while SMTP waits to start DATA', async t => {
    const relay = await smtpRelay(t, 'holdDataPermission');
    const f = await mailFixture(t);
    const inbox = await f.recipient(f.member);
    await f.configureSmtp('127.0.0.1', relay.port);
    const issue = await f.issue('Приёмка товара на изолированном участке');
    await releaseGroup(f,issue.id);
    await eventually(async () => {
      const rows = await f.queue(issue.id);
      return relay.stats().dataReady && rows.some(row => row.user_id === f.member.id) ? true : undefined;
    }, 'SMTP did not reach the final handshake before the change');

    if (change === 'permission revoked') {
      const level = await response<{id: string}>(await f.request(f.admin,
        '/projects/' + f.main.id + '/permission-levels', 'POST', {name: 'Внутренний доступ', principals: ['role:admin']}), 201);
      await response(await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id}), 204);
      assert.equal((await f.request(f.member, '/issues/' + issue.key)).status, 404);
    } else {
      await inbox.setPreferences(false);
      const {enabled} = await response<{enabled: boolean}>(await f.request(f.member, '/mail/preferences'), 200);
      assert.equal(enabled, false);
    }
    relay.mode('healthy');
    const terminal = await eventually(async () => {
      const rows = await f.queue(issue.id);
      return rows.length && rows.every(row => ['skipped', 'sent', 'uncertain', 'failed'].includes(row.state)) ? rows : undefined;
    }, 'Mail did not finish after the SMTP receiver permitted DATA');
    assert.deepEqual(terminal.map(row => row.state), ['skipped'], 'Mail must honor current access and preferences');
    assert.deepEqual(await readMailbox(inbox), []);
    assert.equal(relay.stats().accepted, 0);
  });
}

test('SMTP replica restart retries before DATA and never replays an already accepted message with a lost acknowledgement', async t => {
  const relay = await smtpRelay(t, 'holdDataPermission');
  const running = new Map<ChildProcess, Promise<unknown>>();
  t.after(async () => {
    for (const replica of running.keys()) if (replica.exitCode === null && replica.signalCode === null) replica.kill('SIGKILL');
    await Promise.all(running.values());
  });
  const f = await mailFixture(t, async () => {
    const {MailWorker} = await import('../src/modules/mail/worker');
    const app = await createApp();
    app.get(MailWorker).onApplicationBootstrap = () => undefined;
    return app;
  });
  const inbox = await f.recipient(f.member);
  await f.configureSmtp('127.0.0.1', relay.port);

  async function startReplica() {
    const replica = fork('test/fixtures/mail-replica.ts', {execArgv: ['--import', 'tsx']});
    const exited = once(replica, 'exit');
    running.set(replica, exited);
    const [ready] = await once(replica, 'message', {signal: AbortSignal.timeout(10_000)});
    assert.equal(ready, 'ready');
    return async () => {
      replica.kill('SIGKILL');
      await exited;
      running.delete(replica);
      relay.reset();
    };
  }

  const before = await f.issue('Перезапуск до установленного SMTP-сеанса');
  await releaseGroup(f,before.id);
  const firstShutdown = await startReplica();
  await eventually(async () => {
    const rows = await f.queue(before.id);
    return relay.stats().dataReady > 0 && rows.length ? rows : undefined;
  }, 'GreenMail did not reply to SMTP DATA');
  assert.deepEqual((await f.queue(before.id)).map(row => row.state), ['preparing'],
    'An unsent message must still be retryable when the server has not allowed DATA');
  await firstShutdown();
  await f.db.pool.query("UPDATE mail_delivery SET lease_until=clock_timestamp() WHERE issue_id=$1 AND state='preparing'", [before.id]);
  relay.mode('healthy');
  const secondShutdown = await startReplica();
  await eventually(async () => (await f.queue(before.id)).some(row => row.state === 'sent') ? true : undefined,
    'Restarted replica did not retry pre-DATA work');
  await acceptedWithoutDuplicates(inbox, before.key);

  relay.mode('holdAcknowledgement');
  const after = await f.issue('Перезапуск сразу после принятия SMTP DATA');
  await releaseGroup(f,after.id);
  await eventually(async () => {
    const rows = await f.queue(after.id);
    return relay.stats().accepted === 2 && rows.some(row => row.state === 'sending') ? true : undefined;
  }, 'SMTP must accept DATA before the worker has acknowledged the delivery');
  await secondShutdown();
  await f.db.pool.query("UPDATE mail_delivery SET lease_until=clock_timestamp() WHERE issue_id=$1 AND state='sending'", [after.id]);
  relay.mode('healthy');
  await startReplica();
  await eventually(async () => (await f.queue(after.id)).some(row => row.state === 'uncertain') ? true : undefined,
    'Restarted replica did not recover an expired send lease');
  await delay(600);
  const messages = await readMailbox(inbox);
  assert.equal(messages.length, 2);
  assert.equal(messages.filter(item => item.subject?.startsWith('[' + after.key + ']')).length, 1);
  assert.equal(relay.stats().accepted, 0);
});
