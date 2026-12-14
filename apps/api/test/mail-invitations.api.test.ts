import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { tokenHash } from '../src/core';
import { createGreenmailAccount, readMailbox } from './fixtures/greenmail';
import { eventually, mailFixture } from './fixtures/mail-test';
import { rejected, response } from './issues-fixture';

type Queued = {userId: string; expiresAt: string; delivery: 'email'};
const anonymous = {id: '', cookie: ''};
const password = 'Длинная безопасная парольная фраза!';
const invite = '/invites';

test('mail invitation assigns selected groups only when the recipient redeems a single-use capability', async t => {
  const f = await mailFixture(t);
  await f.db.pool.query(`UPDATE admin_site_settings SET settings=jsonb_set(settings,'{language}','"ru"') WHERE singleton`);
  await f.configureSmtp();
  const inbox = await createGreenmailAccount();
  const input = {email: inbox.email, name: 'Ведущий инженер Петрова', groupIds: [randomUUID()], delivery: 'email'};
  await rejected(await f.request(f.viewer, invite, 'POST', input), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, invite, 'POST', input), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, invite, 'POST', {...input, groupIds:['не uuid']}), 400, 'INVALID_INPUT');
  await f.db.pool.query('INSERT INTO permission_groups(id,name) VALUES($1,$2)', [input.groupIds[0], 'Руководители работ']);
  const pending = await response<Queued>(await f.request(f.admin, invite, 'POST', input), 201);
  assert.deepEqual(Object.keys(pending).sort(), ['delivery', 'expiresAt', 'userId']);
  assert.equal(pending.delivery, 'email');
  const membership = () => f.db.pool.query('SELECT FROM permission_group_members WHERE group_id=$1 AND user_id=$2',
    [input.groupIds[0], pending.userId]);
  assert.equal((await membership()).rowCount, 0);
  const message = await eventually(async () => (await readMailbox(inbox))[0], 'No mail invitation arrived');
  assert.match(message.subject ?? '', /Приглашение/);
  const token = /[?&]token=([a-f0-9]{64})/.exec(message.text ?? '')?.[1];
  assert.ok(token);
  const {rows: [capability]} = await f.db.pool.query(
    'SELECT l.token_hash,d.security_address_hash FROM account_links l JOIN mail_delivery d ON d.id=l.mail_delivery_id WHERE l.user_id=$1',
    [pending.userId],
  );
  assert.deepEqual(capability, {token_hash: tokenHash(token), security_address_hash: tokenHash(input.email)});
  const redeem = () => f.request(anonymous, '/invites/accept', 'POST', {token,password});
  const redeemed = await Promise.all([redeem(),redeem()]);
  assert.deepEqual(redeemed.map(result => result.status).sort(), [204,404]);
  assert.equal((await membership()).rowCount, 1);
  assert.equal((await f.db.pool.query('SELECT FROM mail_verified_addresses WHERE user_id=$1 AND email=$2',[pending.userId,input.email])).rowCount, 1);
});

test('pausing delivery, changing a recipient or revoking a link never sends the old invitation', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const inbox = await createGreenmailAccount();
  const anotherInbox = await createGreenmailAccount();
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '10 minutes'");
  const send = (email: string) => f.request(f.admin, invite, 'POST', {email,name:'Весенняя смена',delivery:'email'});
  const first = await response<Queued>(await send(inbox.email), 201);
  const second = await response<Queued>(await send(anotherInbox.email), 201);
  await f.db.pool.query('UPDATE users SET email=$2 WHERE id=$1', [first.userId,randomUUID()+'@taskcup.test']);
  await response(await f.request(f.admin, invite + '/' + second.userId, 'DELETE'), 204);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await eventually(async () => {
    const {rows} = await f.db.pool.query("SELECT state FROM mail_delivery WHERE user_id=ANY($1::uuid[]) ORDER BY state",
      [[first.userId,second.userId]]);
    return rows.map(row=>row.state).join(',') === 'skipped,skipped' ? true : undefined;
  }, 'Stale invitations still queued');
  assert.equal((await readMailbox(inbox)).length, 0);
  assert.equal((await readMailbox(anotherInbox)).length, 0);
});

test('CSV invitation handles BOM, quoted Cyrillic names and row errors without exposing addresses or links', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const inbox = await createGreenmailAccount();
  const csv = '\uFEFFname,email\r\n"Ким, ""Лена""",' + inbox.email + '\r\n,,,\r\nПовтор,' + inbox.email + '\r\n   ,bad\r\n';
  await rejected(await f.request(f.member, '/invites/import', 'POST', {csv}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, '/invites/import', 'POST', {csv:'email\noleg@example.test'}), 400, 'INVALID_INPUT');
  const bulk = await response<{invited:number; errors:{row:number;code:string}[]}>(
    await f.request(f.admin, '/invites/import', 'POST', {csv}), 201);
  assert.deepEqual(bulk, {invited:1,errors:[
    {row:3,code:'INVALID_INPUT'}, {row:4,code:'EMAIL_IN_USE'}, {row:5,code:'INVALID_INPUT'},
  ]});
  assert.equal((await f.db.pool.query('SELECT name FROM users WHERE email=$1',[inbox.email])).rows[0].name, 'Ким, "Лена"');
  await eventually(async () => (await readMailbox(inbox))[0], 'No bulk invitation arrived');
});

test('delegated administrators and ordinary inviters cannot assign a privileged group', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const delegateGroup = randomUUID();
  const defaultGroup = randomUUID();
  await f.db.pool.query(`INSERT INTO permission_groups(id,name,directory_default_access,directory_product_access)
    VALUES($1,'Управление доступом',false,false),($2,'Работники Taskcup',true,true)`,[delegateGroup,defaultGroup]);
  await f.db.pool.query("INSERT INTO directory_global_grant_groups(action,group_id) VALUES('permission-directory.users.admin',$1)",[delegateGroup]);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[delegateGroup,f.member.id]);
  const a = await createGreenmailAccount();
  const b = await createGreenmailAccount();
  const input = {name:'Участник проверки',email:a.email};
  await rejected(await f.request(f.member,invite,'POST',input),403,'FORBIDDEN');
  await rejected(await f.request(f.member,invite,'POST',{...input,delivery:'email',groupIds:[delegateGroup]}),403,'FORBIDDEN');
  await response(await f.request(f.member,invite,'POST',{...input,delivery:'email'}),201);
  await f.db.pool.query("UPDATE directory_policy SET invitation_mode='everyone' WHERE singleton");
  await rejected(await f.request(f.viewer,invite+'/request','POST',{...input,groupIds:[delegateGroup]}),400,'INVALID_INPUT');
  await response(await f.request(f.viewer,invite+'/request','POST',{...input,email:b.email}),202);

  const box = await eventually(async ()=>(await readMailbox(b))[0],'No ordinary invitation arrived');
  const token = /[?&]token=([a-f0-9]{64})/.exec(box.text ?? '')?.[1];
  assert.ok(token);
  await response(await f.request(anonymous,'/invites/accept','POST',{token,password}),204);
  const {rows} = await f.db.pool.query('SELECT m.group_id FROM permission_group_members m JOIN users u ON u.id=m.user_id WHERE u.email=$1',[b.email]);
  assert.deepEqual(rows,[{group_id:defaultGroup}]);
});

test('system administration tokens may queue email invitations while bearer link retrieval is denied', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const inbox = await createGreenmailAccount();
  const token = async (scope: 'read'|'system:admin') => (await response<{secret:string}>(
    await f.request(f.admin,'/profile/tokens','POST',{name:'Проверка приглашений',scopes:[scope],days:1}),201,
  )).secret;
  const read = await token('read');
  const administrator = await token('system:admin');
  const send = (secret: string, delivery?: 'email') => fetch(f.base + invite,{
    method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:JSON.stringify({email:inbox.email,name:'Участник интеграции',delivery}),
  });
  await rejected(await send(read,'email'),403,'FORBIDDEN');
  await rejected(await send(administrator),403,'FORBIDDEN');
  const queued = await response<Queued>(await send(administrator,'email'),201);
  assert.deepEqual(Object.keys(queued).sort(),['delivery','expiresAt','userId']);
  await eventually(async ()=>(await readMailbox(inbox))[0],'No invitation from API token arrived');
});

test('revoking a token while its invitation waits for the permission lock queues no mail', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const inbox = await createGreenmailAccount();
  const token = await response<{id:string;secret:string}>(await f.request(f.admin,'/profile/tokens','POST', {
    name:'Ожидающее приглашение',scopes:['system:admin'],
  }),201);
  const blocker = await f.db.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock(740301)');
    const waiting = fetch(f.base+invite,{
      method:'POST',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},
      body:JSON.stringify({email:inbox.email,name:'Заявитель',delivery:'email'}),
    });
    await eventually(async () => (await f.db.pool.query(`
      SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
      AND wait_event_type='Lock' AND query='SELECT pg_advisory_xact_lock(740301)'`
    )).rowCount || undefined,'The invitation did not wait on the permission lock',2500);
    await response(await f.request(f.admin,'/profile/tokens/'+token.id,'DELETE'),204);
    await blocker.query('COMMIT');
    await rejected(await waiting,401,'UNAUTHENTICATED');
    assert.equal((await f.db.pool.query('SELECT 1 FROM users WHERE email=$1',[inbox.email])).rowCount,0);
    assert.deepEqual(await readMailbox(inbox),[]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});
