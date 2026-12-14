import {requestPriorityMail} from './fixtures/mail-priority';
import {eventually,mailFixture} from './fixtures/mail-test';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;
const releaseSmtp = (f:Fixture) => f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');

async function queuedReset(f:Fixture,email:string) {
  await requestPriorityMail(f,'password reset',email);
  return eventually(async () => (await f.db.pool.query<{id:string}>(`SELECT id FROM mail_delivery
    WHERE user_id=$1 AND security_kind='password-reset' AND available_at<=now()`,[f.member.id])).rows[0],'reset did not queue');
}

const waitForReset = (f:Fixture,id:string) => eventually(async () => (await f.db.pool.query(
  "SELECT FROM mail_delivery WHERE id=$1 AND state='sent'",[id])).rowCount===1 || undefined,
'password reset did not reach SMTP within five seconds',5000);

export type {Fixture};
export {releaseSmtp, queuedReset, waitForReset};
