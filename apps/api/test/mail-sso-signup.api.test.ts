import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SignupRetention} from '../src/modules/sso/signup';
import {issuedChallenge,solveChallenge} from './fixtures/login-proof';
import {mailFixture,eventually} from './fixtures/mail-test';
import {createGreenmailAccount,readMailbox} from './fixtures/greenmail';
import {response} from './issues-fixture';
import {uploadPeopleArchive} from './site-project-transfer-fixture';

test('self-registration can confirm the address of an author imported by a project admin',async t=>{
  const f = await mailFixture(t);
  const inbox = await createGreenmailAccount();
  const {email} = inbox;
  await f.configureSmtp();
  await response(await f.request(f.admin,'/admin/sso/policy','PUT',{
    signup:'public',restrictInvites:false,requireSsoGroupIds:[],
  }),200);
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  const archive = await uploadPeopleArchive(f,email);
  await archive.complete([{sourceId:archive.sourceId,choice:'inactive'}]);

  const post = (path:string,body:unknown) => fetch(f.base+path,{method:'POST',
    headers:{'content-type':'application/json',origin:'http://taskcup.test','x-taskcup-request':'1'},body:JSON.stringify(body)});
  const captcha = await solveChallenge(await issuedChallenge(await post('/sso/signup/captcha',{email})));
  await response(await post('/sso/signup',{email,captcha}),202);
  const pending = await f.db.pool.query<{id:string}>(`SELECT u.id FROM users u
    JOIN sso_signup_pending p ON p.user_id=u.id WHERE u.email=$1`,[email]);
  assert.equal(pending.rowCount,1,'Signup must create a pending registration for the archived email');
  const code = await eventually(async ()=>(await readMailbox(inbox))[0]?.text?.match(/\b\d{8}\b/)?.[0],
    'Signup verification email');
  const password = 'Длинный секрет из письма!';
  await response(await post('/sso/signup/confirm',{email,name:'Светлана Петрова',code,password}),204);
  await response(await post('/auth/login',{email,password}),200);
  assert.ok((await archive.authors()).every(({id})=>id!==pending.rows[0]!.id));
});

test('public and approved signup require browser proof and mailbox confirmation within 24 hours', async t => {
  const f = await mailFixture(t);
  const inbox = await createGreenmailAccount();
  const {email} = inbox;
  const password = 'Длинный секрет из письма!';
  const post = (path:string,body:unknown) => fetch(f.base+path,{method:'POST',
    headers:{'content-type':'application/json',origin:'http://taskcup.test','x-taskcup-request':'1'},body:JSON.stringify(body)});
  const policy = (signup:string) => f.request(f.admin,'/admin/sso/policy','PUT',{signup,restrictInvites:false,requireSsoGroupIds:[]});
  const start = (captcha:unknown) => post('/sso/signup',{email,captcha});
  const name = 'Светлана Петрова';
  const confirm = (code:string) => post('/sso/signup/confirm',{email,name,code,password});
  assert.equal((await policy('approved')).status,200);
  assert.equal((await post('/sso/signup/captcha',{email})).status,403);
  await f.configureSmtp();
  assert.equal((await policy('public')).status,200);
  assert.equal((await start({challenge:'invalid',nonce:0})).status,400);
  const captcha = await solveChallenge(await issuedChallenge(await post('/sso/signup/captcha',{email})));
  assert.equal((await start(captcha)).status,202);
  assert.equal((await start(captcha)).status,400);
  assert.equal((await post('/auth/login',{email,password})).status,401);
  const code = await eventually(async ()=>(await readMailbox(inbox))[0]?.text?.match(/\b\d{8}\b/)?.[0],'Signup verification email');
  assert.equal((await policy('closed')).status,200);
  assert.equal((await confirm(code)).status,403);
  assert.equal((await policy('approved')).status,200);
  await f.db.pool.query('INSERT INTO sso_domains(name,challenge,verified_at,approved) VALUES($1,$2,now(),true)',[email.split('@')[1],'test']);
  assert.equal((await confirm('123')).status,400);
  await f.db.pool.query(`UPDATE sso_signup_pending p SET expires_at=statement_timestamp()-interval '1 second'
    FROM users u WHERE u.id=p.user_id AND u.email=$1`,[email]);
  assert.equal((await confirm(code)).status,400);
  const renewed = await solveChallenge(await issuedChallenge(await post('/sso/signup/captcha',{email})));
  assert.equal((await start(renewed)).status,202);
  const {rows:[pending]} = await f.db.pool.query<{validForHours:boolean}>(`SELECT
    p.expires_at BETWEEN statement_timestamp()+interval '23 hours 59 minutes'
      AND statement_timestamp()+interval '24 hours' AS "validForHours"
    FROM users u JOIN sso_signup_pending p ON p.user_id=u.id WHERE u.email=$1`,[email]);
  assert.equal(pending?.validForHours,true);
  const freshCode = await eventually(async ()=>(await readMailbox(inbox))[1]?.text?.match(/\b\d{8}\b/)?.[0],'Renewed signup verification email');
  assert.equal((await confirm(freshCode)).status,204);
  assert.equal((await confirm(freshCode)).status,400);
  assert.equal((await post('/auth/login',{email,password})).status,200);
  const {rows:[account]} = await f.db.pool.query<{name:string}>('SELECT name FROM users WHERE email=$1',[email]);
  assert.equal(account?.name,name);
});

test('signup retention deletes only expired unclaimed registrations and skips a locked account',async t=>{
  const f = await mailFixture(t);
  const {rows:[expired,locked,fresh]} = await f.db.pool.query<{id:string}>(`INSERT INTO users(email,name) VALUES
    ('expired@taskcup.test','Просроченная регистрация'),('locked@taskcup.test','Приглашённый пользователь'),
    ('fresh@taskcup.test','Текущая регистрация') RETURNING id`);
  const ids = [expired!.id,locked!.id,fresh!.id];
  await f.db.pool.query(`INSERT INTO sso_signup_pending(user_id,expires_at) VALUES
    ($1,now()-interval '1 hour'),($2,now()-interval '1 hour'),($3,now()+interval '1 hour')`,ids);
  const retention = f.app.get(SignupRetention);
  const client = await f.db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[locked!.id]);
    assert.equal(await retention.purge(),1);
    assert.equal((await client.query('SELECT 1 FROM users WHERE id=$1',[locked!.id])).rowCount,1);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  assert.equal(await retention.purge(),1);
  assert.deepEqual((await f.db.pool.query('SELECT id FROM users WHERE id=ANY($1::uuid[])',[ids])).rows,[{id:fresh!.id}]);
});

test('only confirmation with the mailbox code chooses the registration name',async t=>{
  const f = await mailFixture(t);
  const inbox = await createGreenmailAccount();
  const {email} = inbox;
  const post = (path:string,body:unknown) => fetch(f.base+path,{method:'POST',
    headers:{'content-type':'application/json',origin:'http://taskcup.test','x-taskcup-request':'1'},body:JSON.stringify(body)});
  await f.configureSmtp();
  assert.equal((await f.request(f.admin,'/admin/sso/policy','PUT',
    {signup:'public',restrictInvites:false,requireSsoGroupIds:[]})).status,200);
  const signup = async (name:string) => post('/sso/signup',{name,email,
    captcha:await solveChallenge(await issuedChallenge(await post('/sso/signup/captcha',{email})))});
  assert.equal((await signup('Служба поддержки Taskcup')).status,202);
  const code = await eventually(async ()=>(await readMailbox(inbox))[0]?.text?.match(/\b\d{8}\b/)?.[0],'Signup verification email');
  assert.equal((await signup('Другая незавершённая заявка')).status,202);
  const confirm = (name?:string)=>post('/sso/signup/confirm',{email,code,password:'Длинный секрет владельца!',name});
  assert.equal((await confirm()).status,400);
  assert.equal((await confirm(' ')).status,400);
  const name = 'Светлана Левина';
  const result = await confirm(name);
  assert.equal(result.status,204,await result.text());
  assert.equal((await f.db.pool.query('SELECT name FROM users WHERE email=$1',[email])).rows[0]?.name,name);
});
