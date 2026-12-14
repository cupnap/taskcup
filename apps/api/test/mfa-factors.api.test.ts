import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, randomBytes, randomUUID, sign} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import {otp} from './fixtures/otp';
import {createTestServer, webSetupPayload} from './harness';

const account = {
  email: 'maria-mfa@example.test',
  name: 'Мария Ланская',
  password: 'Длинная парольная фраза надёжная!',
};
const origin = 'http://taskcup.test';

async function fixture(t: TestContext) {
  const server = await createTestServer();
  t.after(() => server.close());
  function request(path: string, method = 'GET', body?: unknown, cookie = '') {
    return fetch(server.base + path, {
      method,
      headers: {
        origin, cookie, 'x-taskcup-request': '1', 'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0 Firefox/141.0',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  const auth = {email: account.email, password: account.password};
  const {id} = await response<{id: string}>(await request('/auth/setup','POST',webSetupPayload(account)),201);
  const passwordLogin = () => request('/auth/login','POST',auth);
  const secret = randomBytes(32).toString('hex');
  const digest = createHash('sha256').update(secret).digest('hex');
  await server.db.pool.query(
    "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
    [id,digest],
  );
  return {...server, request, passwordLogin, id, cookie:'taskcup_session='+secret};
}
async function response<T>(result: Response, expected: number) {
  const body = await result.text();
  assert.equal(result.status, expected, body);
  return (body ? JSON.parse(body) : undefined) as T;
}
function session(result: Response) {
  const cookie = result.headers.get('set-cookie')?.split(';')[0];
  assert.match(cookie ?? '', /^taskcup_session=[a-f0-9]{64}$/);
  return cookie!;
}

type Setup = {ticket:string; secret:string; uri:string};
type Ticket = {step:string; ticket:string};

test('RFC 6238 TOTP enrollment protects existing sessions and consumes OTPs and recovery codes once', async t => {
  const f = await fixture(t);
  await response(await f.request('/profile/mfa'),401);
  await response(await f.request('/profile/mfa/totp/setup','POST',{password:42},f.cookie),400);
  const state = await response(await f.request('/profile/mfa','GET',undefined,f.cookie),200);
  assert.deepEqual(state,{totpEnabled:false,required:false,recoveryRemaining:0});
  await response(await f.request('/profile/mfa/totp/setup','POST',{password:'неверный пароль'},f.cookie),401);
  const other = session(await f.passwordLogin());
  const setup = await response<Setup>(await f.request('/profile/mfa/totp/setup','POST',{password:account.password},f.cookie),201);
  assert.match(setup.uri,/^otpauth:\/\/totp\//);
  const enrollmentCode = otp(setup.secret);
  const enable = () => f.request('/profile/mfa/totp/enable','POST',{ticket:setup.ticket,code:enrollmentCode},f.cookie);
  const pair = await Promise.all([enable(),enable()]);
  assert.deepEqual(pair.map(res => res.status).sort(),[201,404]);
  const {codes} = await response<{codes:string[]}>(pair.find(res => res.status===201)!,201);
  assert.equal(codes.length,10);
  assert.equal(new Set(codes).size,10);
  await response(await f.request('/profile','GET',undefined,other),401);
  await response(await f.request('/profile','GET',undefined,f.cookie),200);
  const statuses = await Promise.all([f.passwordLogin(),f.passwordLogin()]);
  assert.ok(statuses.every(r => !r.headers.has('set-cookie')));
  const tickets = await Promise.all(statuses.map(r => response<Ticket>(r,200)));
  assert.ok(tickets.every(r => r.step==='totp'));
  const complete = (ticket: Ticket, code: string) =>
    f.request('/auth/mfa/complete','POST',{ticket:ticket.ticket,code});
  await response(await complete(tickets[0]!,enrollmentCode),401);
  const recoveryRace = await Promise.all(tickets.map(ticket => complete(ticket,codes[0]!)));
  assert.deepEqual(recoveryRace.map(res => res.status).sort(),[200,401]);
  const login = recoveryRace.find(res => res.status===200)!;
  await response(await f.request('/profile','GET',undefined,session(login)),200);
  await response(await f.request('/auth/mfa/complete','POST',{ticket:'bad',code:'000000'}),400);
  const {recoveryRemaining} = await response<{recoveryRemaining:number}>(
    await f.request('/profile/mfa','GET',undefined,f.cookie),200);
  assert.equal(recoveryRemaining,9);
  const stored = await f.db.pool.query<{reference:string; cipher:string}>(
    "SELECT reference, encode(ciphertext,'hex') AS cipher FROM integration_secrets WHERE namespace='mfa-totp'");
  assert.equal(stored.rows[0]?.reference,f.id);
  assert.ok(!JSON.stringify(stored.rows).includes(setup.secret));
  const reset = await response<{codes:string[]}>(await f.request('/profile/mfa/totp/recovery','POST',
    {password:account.password,code:codes[1]},f.cookie),201);
  assert.equal(reset.codes.length,10);
  const pending = await response<Ticket>(await f.passwordLogin(),200);
  await response(await complete(pending,codes[2]!),401);
  await response(await f.request('/profile/mfa/totp','DELETE',{password:account.password,code:reset.codes[0]},f.cookie),204);
  await response(await complete(pending,reset.codes[1]!),404);
  await response(await f.request('/profile','GET',undefined,session(login)),401);
  const emptied = await f.db.pool.query("SELECT 1 FROM integration_secrets WHERE namespace='mfa-totp'");
  assert.equal(emptied.rowCount,0);
  const audited = await f.db.pool.query<{route:string}>(`
    SELECT route FROM audit_entries WHERE actor_id=$1 AND action='mfa.factors.manage' ORDER BY at`,[f.id]);
  assert.deepEqual(audited.rows.map(row=>row.route),['/profile/mfa/totp/enable','/profile/mfa/totp/recovery','/profile/mfa/totp']);
  const secondSetup = await response<Setup>(
    await f.request('/profile/mfa/totp/setup','POST',{password:account.password},f.cookie),201);
  const secondFactor = await response<{codes:string[]}>(await f.request('/profile/mfa/totp/enable','POST',
    {ticket:secondSetup.ticket,code:otp(secondSetup.secret)},f.cookie),201);
  const attempts = await Promise.all([f.passwordLogin(),f.passwordLogin()]);
  const challenges = await Promise.all(attempts.map(r=>response<Ticket>(r,200)));
  // This backup code is well formed and cannot match an authenticator code.
  for (let attempt=0; attempt<5; attempt++) {
    await response(await complete(challenges[attempt % 2]!, '0000-0000-0000-0000'),401);
  }
  await response(await complete(challenges[1]!,secondFactor.codes[0]!),429);
});

test('group enforcement requires enrollment before access and rejects tickets from before revocation', async t => {
  const f = await fixture(t);
  await response(await f.request('/profile/mfa','GET',undefined,f.cookie),200);
  const group = randomUUID();
  await f.db.pool.query('INSERT INTO permission_groups(id,name) VALUES($1,$2)',[group,'Команда поддержки']);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group,f.id]);
  await f.db.pool.query('INSERT INTO account_security_mfa_groups(group_id) VALUES($1)',[group]);
  await response(await f.request('/profile','GET',undefined,f.cookie),401);
  const initial = await f.passwordLogin();
  assert.equal(initial.headers.get('set-cookie'),null);
  const step = await response<Setup & Ticket>(initial,200);
  assert.equal(step.step,'totp-enroll');
  const complete = () => f.request('/auth/mfa/complete','POST',{ticket:step.ticket,code:otp(step.secret)});
  const enrolled = await complete();
  const {step: outcome,codes,user} = await response<{step:string;codes:string[];user:{id:string}}>(enrolled,200);
  assert.equal(outcome,'recovery');
  assert.equal(user.id,f.id);
  assert.equal(codes.length,10);
  await response(await complete(),404);
  const cookie = session(enrolled);
  await response(await f.request('/profile','GET',undefined,cookie),200);
  await response(await f.request('/profile/mfa/totp','DELETE',{password:account.password,code:codes[0]},cookie),409);
  const pending = await response<Ticket>(await f.passwordLogin(),200);
  await response(await f.request('/admin/security/users/'+f.id+'/sessions','DELETE',undefined,cookie),204);
  await response(await f.request('/auth/mfa/complete','POST',{ticket:pending.ticket,code:codes[0]}),404);
  await response(await f.request('/profile','GET',undefined,cookie),401);
});

function webauthnCredential() {
  const credentialId = randomBytes(32);
  const id = credentialId.toString('base64url');
  const {publicKey, privateKey} = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const publicJwk = publicKey.export({format:'jwk'});
  const publicCose = Buffer.concat([
    Buffer.from('a5010203262001215820','hex'),Buffer.from(publicJwk.x!,'base64url'),
    Buffer.from('225820','hex'),Buffer.from(publicJwk.y!,'base64url'),
  ]);
  const rpHash = createHash('sha256').update(new URL(origin).hostname).digest();
  const clientData = (type: string, challenge: string, at: string) =>
    Buffer.from(JSON.stringify({type,origin:at,challenge}));
  let userHandle = '';
  return {
    register(challenge:string, handle:string) {
      userHandle = handle;
      const authData = Buffer.concat([
        rpHash,Buffer.from([0x45,0,0,0,0]),Buffer.alloc(16),Buffer.from([0,credentialId.length]),credentialId,publicCose,
      ]);
      assert.ok(authData.length < 256);
      const attestation = Buffer.concat([
        Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746158','hex'),
        Buffer.from([authData.length]),authData,
      ]);
      return {id,rawId:id,type:'public-key',clientExtensionResults:{},response:{
        clientDataJSON:clientData('webauthn.create',challenge,origin).toString('base64url'),
        attestationObject:attestation.toString('base64url'),
      }};
    },
    authenticate(challenge:string, counter:number, at=origin, verified=true) {
      const data = clientData('webauthn.get',challenge,at);
      const authData = Buffer.concat([rpHash,Buffer.alloc(5)]);
      authData[32] = verified ? 5 : 1;
      authData.writeUInt32BE(counter,33);
      const signature = sign('sha256',Buffer.concat([authData,createHash('sha256').update(data).digest()]),privateKey);
      return {id,rawId:id,type:'public-key',clientExtensionResults:{},response:{
        clientDataJSON:data.toString('base64url'),authenticatorData:authData.toString('base64url'),
        signature:signature.toString('base64url'),userHandle,
      }};
    },
  };
}

test('WebAuthn registration and sign-in verify origin, user verification, counters and one-time challenges', async t => {
  const f = await fixture(t);
  await response(await f.request('/profile/mfa/passkeys/options','POST',{name:'Рабочий ключ',password:account.password}),401);
  const credential = webauthnCredential();
  const options = await response<{ticket:string;options:{challenge:string;user:{id:string}}}>(
    await f.request('/profile/mfa/passkeys/options','POST',{name:'Рабочий ключ',password:account.password},f.cookie),201);
  const payload = {ticket:options.ticket,response:credential.register(options.options.challenge,options.options.user.id)};
  const saved = await response<{id:string;name:string}>(
    await f.request('/profile/mfa/passkeys','POST',payload,f.cookie),201);
  assert.equal(saved.name,'Рабочий ключ');
  assert.equal(Object.keys(saved).sort().join(','),'createdAt,id,lastUsedAt,name');
  await response(await f.request('/profile/mfa/passkeys','POST',payload,f.cookie),404);
  const listed = await response<{items:Array<{id:string}>}>(await f.request('/profile/mfa/passkeys','GET',undefined,f.cookie),200);
  assert.deepEqual(listed.items.map(k=>k.id),[saved.id]);
  const option = async () => response<{ticket:string;options:{challenge:string}}>(
    await f.request('/auth/passkey/options','POST',{}),201);
  const useKey = (ticket:string, challenge:string, counter:number, at?:string, verified?:boolean) =>
    f.request('/auth/passkey','POST',{ticket,response:credential.authenticate(challenge,counter,at,verified)});
  const wrong = await option();
  await response(await useKey(wrong.ticket,wrong.options.challenge,1,'https://unrelated.example.test'),401);
  await response(await useKey(wrong.ticket,wrong.options.challenge,1),404);
  const unverified = await option();
  await response(await useKey(unverified.ticket,unverified.options.challenge,1,origin,false),401);
  const valid = await option();
  const loggedIn = await useKey(valid.ticket,valid.options.challenge,1);
  await response(loggedIn.clone(),200);
  await response(await f.request('/profile','GET',undefined,session(loggedIn)),200);
  const lower = await option();
  await response(await useKey(lower.ticket,lower.options.challenge,1),401);
  await response(await f.request('/profile/mfa/passkeys/no-uuid','DELETE',{password:account.password},f.cookie),400);
  await response(await f.request('/profile/mfa/passkeys/'+randomUUID(),'DELETE',{password:account.password},f.cookie),404);
  await response(await f.request('/profile/mfa/passkeys/'+saved.id,'DELETE',{password:account.password},f.cookie),204);
  const revoked = await option();
  await response(await useKey(revoked.ticket,revoked.options.challenge,2),401);
  const next = await response<{ticket:string;options:{challenge:string;user:{id:string}}}>(
    await f.request('/profile/mfa/passkeys/options','POST',{name:'Резервный ключ',password:account.password},f.cookie),201);
  const fallback = webauthnCredential();
  const nextPayload = {ticket:next.ticket,response:fallback.register(next.options.challenge,next.options.user.id)};
  await response(await f.request('/profile/mfa/passkeys','POST',nextPayload,f.cookie),201);
  const group = randomUUID();
  await f.db.pool.query('INSERT INTO permission_groups(id,name) VALUES($1,$2)',[group,'Команда разработки']);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group,f.id]);
  await f.db.pool.query('INSERT INTO account_security_mfa_groups(group_id) VALUES($1)',[group]);
  await response(await f.request('/profile','GET',undefined,f.cookie),200);
  const required = await option();
  const signedIn = await f.request('/auth/passkey','POST',{
    ticket:required.ticket,response:fallback.authenticate(required.options.challenge,1),
  });
  await response(signedIn.clone(),200);
  await response(await f.request('/profile','GET',undefined,session(signedIn)),200);

  const route='/admin/api-limits';
  const policy=await response<{version:number}>(await f.request(route,'GET',undefined,f.cookie),200);
  await response(await f.request(route,'PUT',{version:policy.version,ip:{capacity:1,refillPerMinute:1}},f.cookie),200);
  await response(await f.request('/status'),200);
  assert.equal((await f.request('/status')).status,429);
  const recovery=await option();
  const underLimit=await f.request('/auth/passkey','POST',{
    ticket:recovery.ticket,response:fallback.authenticate(recovery.options.challenge,2),
  });
  assert.equal(underLimit.headers.get('Retry-After'),null);
  await response(underLimit.clone(),200);
  await response(await f.request('/profile','GET',undefined,session(underLimit)),200);
});

test('password sign-in with a registered passkey requires that key before TOTP setup', async t => {
  const f = await fixture(t);
  const changeTotp = (cookie:string) => f.request('/profile/mfa/totp/setup','POST',{password:account.password},cookie);
  const oldSetup = await response<Setup>(await changeTotp(f.cookie),201);
  const credential = webauthnCredential();
  const options = await response<{ticket:string;options:{challenge:string;user:{id:string}}}>(
    await f.request('/profile/mfa/passkeys/options','POST',{name:'Рабочий ключ',password:account.password},f.cookie),201);
  await response(await f.request('/profile/mfa/passkeys','POST',{
    ticket:options.ticket,response:credential.register(options.options.challenge,options.options.user.id),
  },f.cookie),201);
  // A password-only session issued under the previous registration behavior.
  await f.db.pool.query('UPDATE sessions SET mfa_verified=false WHERE user_id=$1',[f.id]);
  await response(await changeTotp(f.cookie),403);
  await response(await f.request('/profile/mfa/totp/enable','POST',{
    ticket:oldSetup.ticket,code:otp(oldSetup.secret),
  },f.cookie),403);

  const group = randomUUID();
  await f.db.pool.query('INSERT INTO permission_groups(id,name) VALUES($1,$2)',[group,'Обязательная проверка']);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group,f.id]);
  await f.db.pool.query('INSERT INTO account_security_mfa_groups(group_id) VALUES($1)',[group]);
  const login = await f.passwordLogin();
  assert.equal(login.headers.get('set-cookie'),null);
  type KeyStep = Ticket & {options:{challenge:string};secret?:string;canUseTotp:boolean};
  const step = await response<KeyStep>(login,200);
  assert.equal(step.step,'passkey');
  assert.equal(step.secret,undefined);
  assert.equal(step.canUseTotp,false);
  await response(await f.request('/auth/mfa/complete','POST',{ticket:step.ticket,code:'123456'}),404);
  const useKey = () => f.request('/auth/passkey','POST',{
    ticket:step.ticket,response:credential.authenticate(step.options.challenge,1),
  });
  const verified = await useKey();
  await response(verified.clone(),200);
  await response(await useKey(),404);
  const cookie = session(verified);
  await response(await f.request('/profile','GET',undefined,cookie),200);
  const setup = await response<Setup>(await changeTotp(cookie),201);
  const {codes} = await response<{codes:string[]}>(await f.request('/profile/mfa/totp/enable','POST',{
    ticket:setup.ticket,code:otp(setup.secret),
  },cookie),201);
  const both = await response<KeyStep>(await f.passwordLogin(),200);
  assert.equal(both.step,'passkey');
  assert.equal(both.canUseTotp,true);
  const fallback = await f.request('/auth/mfa/complete','POST',{ticket:both.ticket,code:codes[0]});
  await response(fallback.clone(),200);
  await response(await f.request('/profile','GET',undefined,session(fallback)),200);
  await response(await f.request('/auth/passkey','POST',{
    ticket:both.ticket,response:credential.authenticate(both.options.challenge,2),
  }),404);
});

test('disabling TOTP keeps second-factor session proof while a passkey remains', async t => {
  const f = await fixture(t);
  const verified = async () => (await f.db.pool.query<{mfa_verified:boolean}>(
    'SELECT mfa_verified FROM sessions WHERE token_hash=$1',[createHash('sha256').update(f.cookie.split('=')[1]!).digest('hex')])).rows[0]?.mfa_verified;
  const setup = await response<Setup>(await f.request('/profile/mfa/totp/setup','POST',{password:account.password},f.cookie),201);
  await response(await f.request('/profile/mfa/totp/enable','POST',{ticket:setup.ticket,code:otp(setup.secret)},f.cookie),201);
  const credential = webauthnCredential();
  const options = await response<{ticket:string;options:{challenge:string;user:{id:string}}}>(
    await f.request('/profile/mfa/passkeys/options','POST',{name:'Ключ в ноутбуке',password:account.password},f.cookie),201);
  const key = await response<{id:string}>(await f.request('/profile/mfa/passkeys','POST',{
    ticket:options.ticket,response:credential.register(options.options.challenge,options.options.user.id),
  },f.cookie),201);
  await response(await f.request('/profile/mfa/totp','DELETE',{password:account.password,code:otp(setup.secret,1)},f.cookie),204);
  assert.equal(await verified(),true);
  await response(await f.request('/profile/mfa/passkeys/options','POST',{name:'Запасной ключ',password:account.password},f.cookie),201);
  await response(await f.request('/profile/mfa/passkeys/'+key.id,'DELETE',{password:account.password},f.cookie),204);
  assert.equal(await verified(),false);
  const again = await response<Setup>(await f.request('/profile/mfa/totp/setup','POST',{password:account.password},f.cookie),201);
  await response(await f.request('/profile/mfa/totp/enable','POST',{ticket:again.ticket,code:otp(again.secret)},f.cookie),201);
  assert.equal(await verified(),true);
  await response(await f.request('/profile/mfa/totp','DELETE',{password:account.password,code:otp(again.secret,1)},f.cookie),204);
  assert.equal(await verified(),false);
});
