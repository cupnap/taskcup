import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ImapFlow } from 'imapflow';
import { createTransport, type SendMailOptions } from 'nodemailer';
import { simpleParser } from 'mailparser';

export const greenmailHost = process.env.GREENMAIL_HOST ?? 'greenmail';
export const greenmailSmtpPort = 3465;
export const greenmailImapPort = 3993;

export interface GreenmailAccount {email: string; login: string; password: string}

export async function createGreenmailAccount(email = randomUUID() + '@taskcup.test'): Promise<GreenmailAccount> {
  const secret = createHash('sha256').update('taskcup-greenmail:' + email).digest('hex');
  const account = {email, login: 'qa-' + secret.slice(0, 32), password: secret.slice(32)};
  const users = 'http://' + greenmailHost + ':8080/api/user';
  try {
    await registerMailbox(users, account);
  } catch (error) {
    const transient = error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError');
    if (!transient) throw error;
    // The test server may have created the mailbox before the response timed out.
    // Keep the address and credentials so the conflict check can confirm that write.
    await delay(100);
    await registerMailbox(users, account);
  }
  return account;
}

async function registerMailbox(users: string, account: GreenmailAccount) {
  const result = await fetch(users, {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(account),
    signal: AbortSignal.timeout(5000),
  });
  await result.body?.cancel();
  if (result.status !== 200) {
    const registry = await fetch(users, {signal: AbortSignal.timeout(5000)});
    assert.ok(registry.ok, 'GreenMail account list returned HTTP ' + registry.status);
    const existing = await registry.json() as {login: string; email: string}[];
    assert.ok(existing.some(user => user.email === account.email && user.login === account.login), 'GreenMail did not create the test mailbox');
  }
}

export async function withMailbox<T>(account: GreenmailAccount, work: (imap: ImapFlow) => Promise<T>) {
  const imap = new ImapFlow({
    host: greenmailHost, port: greenmailImapPort, secure: true, logger: false,
    auth: {user: account.login, pass: account.password}, connectionTimeout: 3000, socketTimeout: 5000,
  });
  imap.on('error', () => undefined);
  try {
    await imap.connect();
    return await work(imap);
  } finally {
    if (imap.usable) await imap.logout();
    else imap.close();
  }
}

export async function readMailbox(account: GreenmailAccount, folder = 'INBOX') {
  return withMailbox(account, async imap => {
    const {exists} = await imap.mailboxOpen(folder);
    if (!exists) return [];
    const rows = await imap.fetchAll('1:*', {source: true});
    return Promise.all(rows.map(row => {
      assert.ok(row.source);
      return simpleParser(row.source);
    }));
  });
}

export async function sendGreenmail(account: GreenmailAccount, message: SendMailOptions) {
  const smtp = createTransport({
    host: greenmailHost, port: greenmailSmtpPort, secure: true, connectionTimeout: 3000, socketTimeout: 5000,
    auth: {user: account.login, pass: account.password},
  });
  try { return await smtp.sendMail({from: account.email, ...message}); }
  finally { smtp.close(); }
}
