import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Pool} from 'pg';
import {createTestServer, webSetupPayload} from './harness';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {loginProofBaseBits, loginProofMaxLevel, signLoginProof} from '../src/modules/auth/login-proof';
import {loginProofSecret, SecretKeys, SecretStore} from '../src/modules/secrets';
import {issuedChallenge, referencePrefix, solveChallenge, solveProof, solverHashRate} from './fixtures/login-proof';

const admin = {email:'proof-admin@example.test', name:'Ирина Воронова', password:'Длинная парольная фраза для Taskcup 77!'};
const attacker = '198.51.100.7';
const office = '203.0.113.20';

test('a pre-upgrade login proof key moves into the secret store without invalidating pending challenges',async t=>{
  const original=randomBytes(32).toString('hex');
  const server=await createTestServer(async()=>{
    const legacy=new Pool({connectionString:process.env.DATABASE_URL});
    try { await legacy.query('UPDATE account_login_proof_key SET secret=$1 WHERE singleton',[original]); }
    finally { await legacy.end(); }
    return createApp();
  },undefined,'3655');
  t.after(server.close);
  assert.equal(await new SecretStore(new SecretKeys()).read(server.db.pool,loginProofSecret),original);
  const {rows:[legacy]}=await server.db.pool.query<{kind:string;matchesSealedKey:boolean;fallbackIsStable:boolean}>(`
    SELECT c.relkind AS kind, account.secret=$1 AS "matchesSealedKey",
      account.secret ~ '^[0-9a-f]{64}$' AND account.secret=(
        SELECT secret FROM account_login_proof_key WHERE singleton
      ) AS "fallbackIsStable"
    FROM account_login_proof_key account JOIN pg_class c ON c.oid='account_login_proof_key'::regclass
    WHERE account.singleton`,[original]);
  assert.deepEqual(legacy,{kind:'v',matchesSealedKey:false,fallbackIsStable:true});
  const response=await fetch(server.base+'/auth/captcha',{method:'POST',body:JSON.stringify({email:admin.email}),
    headers:{origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'}});
  const issued=await issuedChallenge(response);
  const binding={bucket:'email:'+tokenHash(admin.email),address:tokenHash('127.0.0.1')};
  assert.equal(issued.challenge,signLoginProof(original,binding,issued.salt,issued.difficulty,Date.parse(issued.expiresAt)));
});

async function fixture(t: TestContext) {
  const previous = process.env.TRUSTED_PROXY_HOST;
  process.env.TRUSTED_PROXY_HOST = '127.0.0.1';
  const server = await createTestServer();
  t.after(async () => {
    if (previous === undefined) delete process.env.TRUSTED_PROXY_HOST;
    else process.env.TRUSTED_PROXY_HOST = previous;
    await server.close();
  });
  const request = (path: string, body: unknown, ip = office) => fetch(server.base + path, {method:'POST',
    headers:{origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json',
      'user-agent':'Mozilla/5.0 Firefox/150.0','x-forwarded-for':ip}, body:JSON.stringify(body)});
  const setup = await request('/auth/setup', webSetupPayload(admin));
  assert.equal(setup.status, 201, await setup.text());
  const login = (body: object = {}, ip = office) => request('/auth/login', {email:admin.email, password:admin.password, ...body}, ip);
  const challenge = (ip = office, email = admin.email) => request('/auth/captcha', {email}, ip).then(issuedChallenge);
  const fail = async (ip = office, email = admin.email, captcha?: object) =>
    expectStatus(await request('/auth/login', {email, password:'неверный пароль '+randomBytes(3).toString('hex'), captcha}, ip), 401);
  const key = async () => {
    const secret=await new SecretStore(new SecretKeys()).read(server.db.pool,loginProofSecret);
    assert.ok(secret);
    return secret;
  };
  const binding = (ip: string, email = admin.email) => ({bucket:'email:' + tokenHash(email), address:tokenHash(ip)});
  return {...server, request, login, challenge, fail, key, binding};
}

async function expectStatus(res: Response, status: number, code?: string) {
  const text = await res.text();
  assert.equal(res.status, status, text);
  if (code) assert.equal((JSON.parse(text) as {error:{code:string}}).error.code, code);
}

test('the login challenge is a signed proof of work without image or audio and the reference solver meets the time budget', async t => {
  const f = await fixture(t);
  for (let n=0; n<3; n++) await f.fail();
  await expectStatus(await f.login(), 400, 'CAPTCHA_REQUIRED');
  await expectStatus(await f.request('/auth/captcha', {email:'не-адрес'}), 400, 'INVALID_INPUT');
  await expectStatus(await f.request('/auth/captcha', {email:admin.email, language:'ru'}), 400, 'INVALID_INPUT');
  const issued = await f.challenge();
  assert.deepEqual(Object.keys(issued).sort(), ['challenge','difficulty','expiresAt','salt']);
  assert.match(issued.salt, /^[0-9a-f]{32}$/);
  assert.equal(issued.difficulty, loginProofBaseBits);
  const lifetime = Date.parse(issued.expiresAt) - Date.now();
  assert.ok(lifetime > 4*60_000 && lifetime <= 10*60_000, String(lifetime));
  const rate = solverHashRate();
  const expected = (bits: number) => 2**bits / rate;
  assert.ok(expected(loginProofBaseBits) >= 0.1 && expected(loginProofBaseBits) <= 2, 'base level ' + expected(loginProofBaseBits) + ' s');
  assert.ok(expected(loginProofBaseBits + loginProofMaxLevel) >= 5, 'high level ' + expected(loginProofBaseBits + loginProofMaxLevel) + ' s');
  const started = performance.now();
  const proof = await solveChallenge(issued);
  const seconds = (performance.now() - started) / 1000;
  assert.ok(seconds < 10*expected(loginProofBaseBits), 'solved in ' + seconds + ' s');
  assert.ok(Math.clz32(referencePrefix(issued.salt, proof.nonce)) >= issued.difficulty);
  for (let nonce=0; nonce<Math.min(proof.nonce,5000); nonce++)
    assert.ok(Math.clz32(referencePrefix(issued.salt, nonce)) < issued.difficulty);
  const {rows:[before]} = await f.db.pool.query<{n:number}>('SELECT count(*)::int n FROM account_login_proofs');
  assert.equal(before!.n, 0);
  await expectStatus(await f.login({captcha:{challenge:issued.challenge, nonce:proof.nonce === 0 ? 1 : proof.nonce - 1}}), 400, 'CAPTCHA_REQUIRED');
  await expectStatus(await f.login({captcha:proof}), 200);
  await expectStatus(await f.login({captcha:proof}), 400, 'CAPTCHA_REQUIRED');
});

test('a solved challenge is single-use, bound to the account and address, unforgeable and expires', async t => {
  const f = await fixture(t);
  for (let n=0; n<3; n++) await f.fail();
  const victim = await solveChallenge(await f.challenge());
  await expectStatus(await f.login({captcha:victim}, attacker), 400, 'CAPTCHA_REQUIRED');
  const parallel = await Promise.all([f.login({captcha:victim}), f.login({captcha:victim})]);
  assert.deepEqual(parallel.map(res => res.status).sort(), [200,400]);
  await expectStatus(await f.login({captcha:victim}), 400, 'CAPTCHA_REQUIRED');
  const foreignAccount = await solveChallenge(await f.challenge(office, 'kirill-0@example.test'));
  await expectStatus(await f.login({captcha:foreignAccount}), 400, 'CAPTCHA_REQUIRED');
  const [salt,bits,expires] = victim.challenge.split('.');
  const lowered = [salt, Number(bits)-1, expires].join('.') + '.' + victim.challenge.split('.')[3];
  await expectStatus(await f.login({captcha:{challenge:lowered, nonce:victim.nonce}}), 400, 'CAPTCHA_REQUIRED');
  const forged = signLoginProof('чужой ключ', f.binding(office), salt!, Number(bits), Number(expires));
  await expectStatus(await f.login({captcha:{challenge:forged, nonce:victim.nonce}}), 400, 'CAPTCHA_REQUIRED');
  const key = await f.key();
  const staleSalt = randomBytes(16).toString('hex');
  const stale = signLoginProof(key, f.binding(office), staleSalt, loginProofBaseBits, Date.now() - 1000);
  await expectStatus(await f.login({captcha:{challenge:stale, nonce:await solveProof(staleSalt, loginProofBaseBits)}}), 400, 'CAPTCHA_REQUIRED');
  const easySalt = randomBytes(16).toString('hex');
  const easy = signLoginProof(key, f.binding(office), easySalt, loginProofBaseBits - 4, Date.now() + 60_000);
  await expectStatus(await f.login({captcha:{challenge:easy, nonce:await solveProof(easySalt, loginProofBaseBits - 4)}}), 400, 'CAPTCHA_REQUIRED');
  for (const captcha of [{challenge:'', nonce:1}, {challenge:victim.challenge, nonce:-1}, {challenge:victim.challenge, nonce:1.5},
    {challenge:victim.challenge, nonce:2**32}, {challenge:'x'.repeat(300), nonce:1}, {challenge:victim.challenge, nonce:'1'},
    {challenge:victim.challenge, nonce:1, id:'старое поле'}])
    await expectStatus(await f.login({captcha}), 400, 'INVALID_INPUT');
  await expectStatus(await f.login({captcha:{challenge:'a.b.c.d', nonce:1}}), 400, 'CAPTCHA_REQUIRED');
  await expectStatus(await f.login({captcha:{challenge:'1.2.3', nonce:1}}), 400, 'CAPTCHA_REQUIRED');
});

test('difficulty grows with failures for the pair and the address but not for other addresses', async t => {
  const f = await fixture(t);
  for (let n=0; n<3; n++) await f.fail(attacker);
  const first = await f.challenge(attacker);
  assert.equal(first.difficulty, loginProofBaseBits);
  await f.fail(attacker, admin.email, await solveChallenge(first));
  const second = await f.challenge(attacker);
  assert.equal(second.difficulty, loginProofBaseBits + 1);
  await expectStatus(await f.login({captcha:await solveChallenge(first)}, attacker), 400, 'CAPTCHA_REQUIRED');
  await f.fail(attacker, admin.email, await solveChallenge(second));
  assert.equal((await f.challenge(attacker)).difficulty, loginProofBaseBits + 2);
  await expectStatus(await f.login({captcha:await solveChallenge(await f.challenge(attacker))}, attacker), 429, 'RATE_LIMITED');
  const fresh = await f.challenge(office);
  assert.equal(fresh.difficulty, loginProofBaseBits);
  await expectStatus(await f.login({captcha:await solveChallenge(fresh)}, office), 200);
  const sprayed: number[] = [];
  for (let n=0; n<20; n++) {
    await f.fail(attacker, 'staff-'+n+'@example.test');
    sprayed.push((await f.challenge(attacker, 'new-'+n+'@example.test')).difficulty);
  }
  assert.ok(sprayed.every((bits, i) => i === 0 || bits >= sprayed[i-1]!), sprayed.join(','));
  assert.equal(sprayed.at(-1), loginProofBaseBits + loginProofMaxLevel);
  assert.equal((await f.challenge('192.0.2.44', 'new-0@example.test')).difficulty, loginProofBaseBits);
});

test('solved challenges never lift the pair limit across email spellings and untrusted forwarded addresses are ignored', async t => {
  const f = await fixture(t);
  const spellings = [admin.email, admin.email.toUpperCase(), '  ' + admin.email + '  ', 'Proof-Admin@Example.TEST'];
  const verdicts: number[] = [];
  for (let n=0; n<8; n++) {
    const email = spellings[n % 4]!;
    let res = await f.request('/auth/login', {email, password:'перебор '+n}, attacker);
    if (res.status === 400) {
      const captcha = await solveChallenge(await issuedChallenge(await f.request('/auth/captcha', {email}, attacker)));
      res = await f.request('/auth/login', {email, password:'перебор '+n, captcha}, attacker);
    }
    verdicts.push(res.status);
  }
  assert.deepEqual(verdicts, [401,401,401,401,401,429,429,429]);
  await expectStatus(await f.login({captcha:await solveChallenge(await f.challenge(attacker))}, attacker), 429, 'RATE_LIMITED');
  await expectStatus(await f.login({captcha:await solveChallenge(await f.challenge(office))}, office), 200);
  await f.db.pool.query('UPDATE account_security_policy SET captcha_after=0');
  await f.db.pool.query('DELETE FROM login_limits');
  delete process.env.TRUSTED_PROXY_HOST;
  const rotating: number[] = [];
  for (let n=0; n<8; n++)
    rotating.push((await f.request('/auth/login', {email:spellings[n % 4], password:'нет '+n}, '10.9.8.'+n)).status);
  assert.deepEqual(rotating, [401,401,401,401,401,429,429,429]);
});
