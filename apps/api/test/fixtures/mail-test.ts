import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import type { Pool } from 'pg';
import { defaultMailPreferences, type Issue } from '@taskcup/shared';
import { issueFixture, response, type IssueTestUser } from '../issues-fixture';
import { createGreenmailAccount, greenmailHost, greenmailSmtpPort } from './greenmail';

export async function eventually<T>(work: () => Promise<T | undefined>, message: string, timeoutMs = 16_000): Promise<T> {
  const end = performance.now() + timeoutMs;
  do {
    const result = await work();
    if (result !== undefined) return result;
    await delay(50);
  } while (performance.now() < end);
  assert.fail(message);
}

// A poll already in progress sets the next poll time when it finishes, so wait for its lease to end.
export async function pollInbox(pool: Pool, handlerId: string) {
  await eventually(async () => {
    const {rowCount} = await pool.query(
      'UPDATE mail_inbox_handlers SET next_poll_at=clock_timestamp() WHERE id=$1 AND lease_id IS NULL', [handlerId],
    );
    return rowCount || undefined;
  }, 'The previous poll must release the mailbox');
}

export async function mailFixture(t: TestContext, makeApp?: Parameters<typeof issueFixture>[1]) {
  const previousAllowlist = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = greenmailHost + ',127.0.0.1';
  t.after(() => {
    if (previousAllowlist === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previousAllowlist;
  });

  const f = await issueFixture(t, makeApp);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const smtp = await createGreenmailAccount();

  async function configureSmtp(host = greenmailHost, port = greenmailSmtpPort) {
    return response(await f.request(f.admin, '/admin/mail/smtp', 'PUT', {
      host, port, security: 'tls', username: smtp.login, password: smtp.password, from: smtp.email,
    }), 200);
  }

  async function recipient(user: IssueTestUser, preferences = defaultMailPreferences) {
    const inbox = await createGreenmailAccount();
    await f.db.pool.query("UPDATE users SET email=$2,language='en',time_zone='Europe/Athens' WHERE id=$1", [user.id, inbox.email]);
    const setPreferences = async (enabled: boolean) => response(await f.request(user, '/mail/preferences', 'PUT',
      {...preferences, enabled}), 200);
    await setPreferences(true);
    return {...inbox, setPreferences};
  }

  async function issue(title: string, assigneeId = f.member.id) {
    return response<Issue>(await f.request(f.admin, f.list, 'POST', {title, assigneeId}), 201);
  }

  async function queue(issueId: string) {
    const {rows} = await f.db.pool.query<{id: string; state: string; count: number; user_id: string}>(
      'SELECT id,state,jsonb_array_length(items) AS count,user_id FROM mail_delivery WHERE issue_id=$1 ORDER BY id', [issueId],
    );
    return rows;
  }

  return {...f, smtp, configureSmtp, recipient, issue, queue};
}
