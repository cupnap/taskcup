import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {ApiTokenInfo} from '@taskcup/shared';
import {tokenHash} from '../src/core';
import {hashPassword} from '../src/modules/users';
import {readMailbox} from './fixtures/greenmail';
import {eventually, mailFixture} from './fixtures/mail-test';
import {rejected, response, type IssueTestUser} from './issues-fixture';

const password = 'Длинная секретная фраза 815!';
const freshPassword = 'Совершенно иная парольная фраза!';
const tokenInput = {name:'Сценарий отчётности',scopes:['read'],days:30};
const forgot = '/auth/forgot-password';
const adminVerification = '/auth/admin/verify';
const tokenVerification = '/profile/tokens/verification';

async function fixture(t: TestContext) {
  const f = await mailFixture(t);
  await f.configureSmtp();
  await f.db.pool.query('UPDATE users SET password_hash=$1 WHERE id=ANY($2::uuid[])',
    [await hashPassword(password),[f.admin.id,f.member.id,f.viewer.id]]);
  const anonymous = {id:'',cookie:''};
  const inbox = await f.recipient(f.member);
  const verify = () => f.db.pool.query(`INSERT INTO mail_verified_addresses(user_id,email)
    SELECT id,email FROM users WHERE id=$1 ON CONFLICT(user_id) DO UPDATE SET email=excluded.email`, [f.member.id]);
  const client = async () => {
    const token = randomBytes(32).toString('hex');
    const {rows:[session]} = await f.db.pool.query<{id:string}>(
      "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day') RETURNING id",
      [f.member.id,tokenHash(token)]);
    return {id:f.member.id,cookie:'taskcup_session='+token,sessionId:session!.id};
  };
  const mail = (subject: string) => eventually(async () =>
    (await readMailbox(inbox)).find(message => message.subject === subject), 'Security message did not arrive: ' + subject);
  const sendForgot = (email: string) => f.request(anonymous, forgot, 'POST', {email});
  const tokenCreate = (actor: IssueTestUser) => f.request(actor,'/profile/tokens','POST',tokenInput);
  return {...f,inbox,anonymous,verify,client,mail,sendForgot,tokenCreate};
}

test('a Spanish recipient receives password reset instructions in Spanish', async t => {
  const f = await fixture(t);
  await response(await f.request(f.member, '/profile', 'PATCH', {language:'es'}), 200);
  await f.verify();
  await response(await f.sendForgot(f.inbox.email), 202);
  const message = await f.mail('Restablece tu contraseña de Taskcup');
  assert.match(message.text ?? '', /Abre el enlace en el plazo de una hora/);
  assert.match(String(message.html), /<html lang="es"/);
});

test('verified self reset is non-enumerating, throttled, single-use and revokes sessions', async t => {
  const f = await fixture(t);
  await rejected(await f.sendForgot('bad'),400,'INVALID_INPUT');
  const generic = {status:'queued'};
  assert.deepEqual(await response(await f.sendForgot('unknown-taskcup@example.test'),202),generic);
  assert.deepEqual(await response(await f.sendForgot(f.inbox.email),202),generic);
  await f.verify();
  await f.db.pool.query("UPDATE security_verification_limits SET expires_at=now()-interval '1 second'");
  const simultaneous = await Promise.all([f.sendForgot(f.inbox.email),f.sendForgot(f.inbox.email)]);
  for (const result of simultaneous) assert.deepEqual(await response(result,202),generic);
  const message = await f.mail('Reset your Taskcup password');
  const token = /[?&]token=([a-f0-9]{64})/.exec(message.text || '')?.[1];
  assert.ok(token);
  const {rows:[link]} = await f.db.pool.query<{token_hash:string;mail_delivery_id:string}>(
    "SELECT token_hash,mail_delivery_id FROM account_links WHERE user_id=$1 AND purpose='self-reset'",[f.member.id]);
  assert.ok(link);
  assert.equal(link.token_hash,tokenHash(token));
  await rejected(await f.request(f.admin,'/admin/mail/queue/'+randomUUID()+'/retry','POST',{}),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,'/admin/mail/queue/'+link.mail_delivery_id+'/retry','POST',{}),404,'NOT_FOUND');
  const queue = await response<{items:unknown[]}>(await f.request(f.admin,'/admin/mail/queue'),200);
  assert.deepEqual(queue.items,[]);
  const redeem = () => f.request(f.anonymous,'/auth/reset','POST',{token,password:freshPassword});
  const claims = await Promise.all([redeem(),redeem()]);
  assert.deepEqual(claims.map(result => result.status).sort(),[204,404]);
  await rejected(await f.request(f.member,'/profile'),401,'UNAUTHENTICATED');
  await response(await f.request(f.anonymous,'/auth/login','POST',{email:f.inbox.email,password:freshPassword}),200);
});

test('forgot-password responses have the same median with or without a verified account', async t => {
  const f = await fixture(t);
  await f.verify();
  // Keep every request eligible for the measurement and model a slow write for verified accounts.
  await f.db.pool.query(`
    CREATE FUNCTION expire_test_security_limits() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.expires_at := '-infinity'; RETURN NEW; END $$;
    CREATE TRIGGER expire_test_security_limits BEFORE INSERT OR UPDATE ON security_verification_limits
      FOR EACH ROW EXECUTE FUNCTION expire_test_security_limits();
    CREATE FUNCTION slow_test_reset_link() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(0.15); RETURN NEW; END $$;
    CREATE TRIGGER slow_test_reset_link BEFORE INSERT OR UPDATE ON account_links
      FOR EACH ROW WHEN (NEW.purpose = 'self-reset') EXECUTE FUNCTION slow_test_reset_link();
  `);
  const measure = async (email: string) => {
    const start = performance.now();
    assert.deepEqual(await response(await f.sendForgot(email),202), {status:'queued'});
    return performance.now() - start;
  };
  const verified: number[] = [];
  const unknown: number[] = [];
  const missing = randomUUID()+'@example.test';
  let previousDelivery: string | undefined;
  for (let i = 0; i < 30; i++) {
    if (i % 2 === 0) unknown.push(await measure(missing));
    verified.push(await measure(f.inbox.email));
    if (i % 2 !== 0) unknown.push(await measure(missing));
    previousDelivery = await eventually(async () => {
      const {rows:[link]} = await f.db.pool.query<{mail_delivery_id:string}>(
        "SELECT mail_delivery_id FROM account_links WHERE user_id=$1 AND purpose='self-reset'",[f.member.id]);
      if (link?.mail_delivery_id !== previousDelivery) return link?.mail_delivery_id;
    },'Verified request did not prepare a reset link');
  }
  const median = (samples: number[]) => {
    samples.sort((a,b) => a-b);
    return (samples[14]! + samples[15]!) / 2;
  };
  const verifiedMedian = median(verified);
  const unknownMedian = median(unknown);
  t.diagnostic(`Medians: verified ${verifiedMedian.toFixed(2)} ms, unknown ${unknownMedian.toFixed(2)} ms`);
  assert.ok(Math.abs(verifiedMedian - unknownMedian) < 10, 'Median difference must be less than 10 ms');
});

test('disabled users and changed verified addresses suppress pending security mail', async t => {
  const f = await fixture(t);
  await f.verify();
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '10 minutes'");
  await response(await f.sendForgot(f.inbox.email),202);
  const job = await eventually(async () => {
    const {rows:[row]} = await f.db.pool.query<{id:string}>(
      "SELECT id FROM mail_delivery WHERE user_id=$1 AND security_kind='password-reset'",[f.member.id]);
    return row;
  },'Reset delivery was not queued');
  await f.db.pool.query("UPDATE users SET email=$2 WHERE id=$1",[f.member.id,randomUUID()+'@taskcup.test']);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await eventually(async () => {
    const {rows:[row]} = await f.db.pool.query<{state:string}>('SELECT state FROM mail_delivery WHERE id=$1',[job.id]);
    return row?.state === 'skipped' ? true : undefined;
  },'Reset for the old mailbox should be skipped');
  assert.equal((await readMailbox(f.inbox)).length,0);

  await f.db.pool.query('UPDATE users SET email=$2 WHERE id=$1',[f.member.id,f.inbox.email]);
  await f.verify();
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '10 minutes'");
  await response(await f.tokenCreate(f.member),201);
  const notice = await eventually(async () => {
    const {rows:[row]} = await f.db.pool.query<{id:string}>(
      "SELECT id FROM mail_delivery WHERE user_id=$1 AND security_kind='token-created'",[f.member.id]);
    const dead = await f.db.pool.query<{error:string}>(
      "SELECT error FROM outbox_dead_letters WHERE type='mfa.security.notice' AND consumer='mail.enqueue.security'");
    assert.deepEqual(dead.rows,[]);
    return row;
  },'Security notice was not queued');
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await eventually(async () => {
    const {rows:[row]} = await f.db.pool.query<{state:string}>('SELECT state FROM mail_delivery WHERE id=$1',[notice.id]);
    return row?.state === 'skipped' ? true : undefined;
  },'Notice for a disabled account should be skipped');
  assert.equal((await readMailbox(f.inbox)).length,0);
});

test('WebSudo grants only a live administrator session, expires and can be ended', async t => {
  const f = await fixture(t);
  await f.db.pool.query('UPDATE account_security_policy SET admin_reauth_minutes=5');
  await rejected(await f.request(f.member,'/users'),403,'FORBIDDEN');
  await rejected(await f.request(f.member,adminVerification,'POST',{password}),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,'/users'),403,'ADMIN_VERIFICATION_REQUIRED');
  await response(await f.request(f.admin,'/profile'),200);
  await rejected(await f.request(f.admin,adminVerification,'POST',{password:[]}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,adminVerification,'POST',{password:'неверный пароль'}),401,'INVALID_CREDENTIALS');
  assert.deepEqual(await response(await f.request(f.admin,adminVerification),200),{required:true,verified:false});
  await response(await f.request(f.admin,adminVerification,'POST',{password}),204);
  assert.deepEqual(await response(await f.request(f.admin,adminVerification),200),{required:true,verified:true});
  await response(await f.request(f.admin,'/users'),200);
  const {rows:[audit]} = await f.db.pool.query<{actor_id:string;route:string}>(
    "SELECT actor_id,route FROM audit_entries WHERE route='/auth/admin/verify'");
  assert.deepEqual(audit,{actor_id:f.admin.id,route:'/auth/admin/verify'});
  await f.db.pool.query("UPDATE sessions SET admin_verified_until=now()-interval '1 second' WHERE user_id=$1",[f.admin.id]);
  await rejected(await f.request(f.admin,'/users'),403,'ADMIN_VERIFICATION_REQUIRED');
  await response(await f.request(f.admin,adminVerification,'POST',{password}),204);
  await response(await f.request(f.admin,adminVerification,'DELETE'),204);
  await rejected(await f.request(f.admin,'/users'),403,'ADMIN_VERIFICATION_REQUIRED');
});

test('administrator MFA reset revokes proofs, is audited and emails the verified user', async t => {
  const f = await fixture(t);
  await f.verify();
  const group = randomUUID();
  await f.db.pool.query('INSERT INTO permission_groups(id,name) VALUES($1,$2)',[group,'Группа двухэтапной проверки']);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group,f.member.id]);
  await f.db.pool.query('INSERT INTO account_security_mfa_groups(group_id) VALUES($1)',[group]);
  await f.db.pool.query('INSERT INTO mfa_totp(user_id,last_step) VALUES($1,0)',[f.member.id]);
  await f.db.pool.query('INSERT INTO mfa_recovery_codes(user_id,code_hash) VALUES($1,$2)',[f.member.id,tokenHash('1234-5678-ABCD-EF01')]);
  await f.db.pool.query(`INSERT INTO mfa_passkeys(user_id,credential_id,public_key,signature_counter,name)
    VALUES($1,'member-key',$2,0,'Рабочий ключ')`,[f.member.id,Buffer.from([0])]);
  await f.db.pool.query('UPDATE sessions SET mfa_verified=true WHERE user_id=$1',[f.member.id]);
  const before = await response<{step:string;ticket:string}>(await f.request(f.anonymous,'/auth/login','POST',{email:f.inbox.email,password}),200);
  assert.ok(before.ticket);
  await f.db.pool.query('UPDATE account_security_policy SET admin_reauth_minutes=5');
  const reset = (id:string) => '/admin/security/users/'+id+'/reset-mfa';
  await rejected(await f.request(f.member,reset(f.member.id),'POST'),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,reset(f.member.id),'POST'),403,'ADMIN_VERIFICATION_REQUIRED');
  await response(await f.request(f.admin,adminVerification,'POST',{password}),204);
  await rejected(await f.request(f.admin,reset('not-an-id'),'POST'),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,reset(randomUUID()),'POST'),404,'NOT_FOUND');
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '10 minutes'");
  const results = await Promise.all([1,2].map(() => f.request(f.admin,reset(f.member.id),'POST')));
  assert.deepEqual(results.map(r=>r.status),[204,204]);
  await rejected(await f.request(f.member,'/profile'),401,'UNAUTHENTICATED');
  await response(await f.request(f.anonymous,'/auth/mfa/complete','POST',{ticket:before.ticket,code:'1234-5678-abcd-ef01'}),404);
  const login = await f.request(f.anonymous,'/auth/login','POST',{email:f.inbox.email,password});
  assert.equal(login.headers.get('set-cookie'),null);
  assert.equal((await response<{step:string}>(login,200)).step,'totp-enroll');
  const {rows} = await f.db.pool.query<{actor_id:string;object_id:string}>(
    "SELECT actor_id,object_id FROM audit_entries WHERE route='/admin/security/users/:id/reset-mfa'",[]);
  assert.ok(rows.length > 0);
  assert.ok(rows.every(row => row.actor_id === f.admin.id && row.object_id === f.member.id));
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  const notice = await f.mail('Your Taskcup two-step verification was reset');
  assert.match(notice.text ?? '',/administrator/i);
  assert.equal((await readMailbox(f.inbox)).filter(message=>message.subject===notice.subject).length,1);
});

test('token email OTP is session-bound, expires after inactivity, and emits a private security notice', async t => {
  const f = await fixture(t);
  const foreign = await response<ApiTokenInfo>(await f.tokenCreate(f.viewer),201);
  await f.db.pool.query('UPDATE account_security_policy SET token_verification=true');
  const request = (actor: IssueTestUser) => f.request(actor,tokenVerification+'/request','POST');
  const confirm = (actor: IssueTestUser,code: string) => f.request(actor,tokenVerification+'/confirm','POST',{code});
  await rejected(await f.tokenCreate(f.member),403,'TOKEN_VERIFICATION_REQUIRED');
  await rejected(await request(f.member),409,'MAIL_ADDRESS_UNVERIFIED');
  await rejected(await confirm(f.member,'invalid'),400,'INVALID_INPUT');
  await f.verify();
  await response(await request(f.member),202);
  await rejected(await request(f.member),429,'RATE_LIMITED');
  const message = await f.mail('Verify your Taskcup identity');
  const code = /\b([0-9]{8})\b/.exec(message.text || '')?.[1];
  assert.ok(code);
  const other = await f.client();
  await rejected(await confirm(other,code),400,'TOKEN_VERIFICATION_CODE');
  await rejected(await confirm(f.member,code === '00000000' ? '00000001' : '00000000'),400,'TOKEN_VERIFICATION_CODE');
  const confirmations = await Promise.all([confirm(f.member,code),confirm(f.member,code)]);
  assert.deepEqual(confirmations.map(result => result.status).sort(),[204,400]);
  await rejected(await f.tokenCreate(other),403,'TOKEN_VERIFICATION_REQUIRED');
  const token = await response<ApiTokenInfo & {secret:string}>(await f.tokenCreate(f.member),201);
  const notice = await f.mail('A Taskcup API token was created');
  assert.ok(!notice.text?.includes(token.secret));
  assert.ok(!notice.text?.includes(tokenInput.name));
  await rejected(await f.request(f.member,'/profile/tokens/'+randomUUID(),'DELETE'),404,'NOT_FOUND');
  await rejected(await f.request(f.member,'/profile/tokens/'+foreign.id,'DELETE'),404,'NOT_FOUND');
  await f.db.pool.query("UPDATE sessions SET tokens_verified_until=now()-interval '1 second' WHERE user_id=$1",[f.member.id]);
  await rejected(await f.tokenCreate(f.member),403,'TOKEN_VERIFICATION_REQUIRED');
  await response(await f.request(other,'/profile/tokens/'+token.id,'DELETE'),204);
  await rejected(await f.request(f.member,'/profile/tokens/'+token.id,'DELETE'),404,'NOT_FOUND');
});

test('security mail is independent of issue preferences and OTP is dropped when its session is revoked', async t => {
  const f = await fixture(t);
  await f.verify();
  await f.inbox.setPreferences(false);
  await response(await f.request(f.anonymous,'/auth/login','POST',{email:f.inbox.email,password}),200);
  const device = await f.mail('New device signed in to Taskcup');
  assert.ok(device.text?.includes('/profile/security'));
  await response(await f.request(f.anonymous,'/auth/login','POST',{email:f.inbox.email,password}),200);
  const {rows:[noticeCount]} = await f.db.pool.query<{count:number}>(`
    SELECT count(*)::int FROM outbox_events WHERE type='mfa.security.notice'
    AND payload @> jsonb_build_object('userId',$1::text,'kind','new-device')`,[f.member.id]);
  assert.equal(noticeCount?.count,1);

  await response(await f.request(f.member,'/profile/password','POST',{currentPassword:password,password:freshPassword}),204);
  const changed = await f.mail('Your Taskcup password was changed');
  assert.ok(!changed.text?.includes(freshPassword));

  await f.db.pool.query('UPDATE account_security_policy SET token_verification=true');
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '10 minutes'");
  const other = await f.client();
  await response(await f.request(other,tokenVerification+'/request','POST'),202);
  const {rows:[challenge]} = await f.db.pool.query<{delivery_id:string}>(
    'SELECT delivery_id FROM token_verification_challenges WHERE session_id=$1',[other.sessionId]);
  assert.ok(challenge);
  await response(await f.request(other,'/auth/logout','POST'),204);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await eventually(async () => {
    const {rows:[row]} = await f.db.pool.query<{state:string}>(
      'SELECT state FROM mail_delivery WHERE id=$1',[challenge.delivery_id]);
    return row?.state === 'skipped' ? true : undefined;
  },'OTP for a revoked session should be skipped');
  assert.deepEqual((await readMailbox(f.inbox)).map(message => message.subject).sort(),
    ['New device signed in to Taskcup','Your Taskcup password was changed']);
});
