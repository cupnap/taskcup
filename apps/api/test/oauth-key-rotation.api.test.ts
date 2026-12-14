import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash,createPublicKey,generateKeyPair,verify,type JsonWebKey} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {migrate} from '../src/migrate';
import {OAuthRetention} from '../src/modules/oauth/retention';
import {SecretStore} from '../src/modules/secrets';
import {oauthFixture,type Tokens} from './fixtures/oauth';
import {response} from './issues-fixture';

function claims(token:string,index:number):Record<string,unknown> {
  return JSON.parse(Buffer.from(token.split('.')[index]!,'base64url').toString());
}

test('userinfo and ID tokens disclose only the verified current address with the email scope',async t=>{
  const f=await oauthFixture(t);
  async function check(email?:string) {
    const pair=await response<Tokens>(await f.exchange(await f.code()),200);
    const user=await response<Record<string,unknown>>(await fetch(f.base+'/oauth/userinfo',{
      headers:{authorization:'Bearer '+pair.access_token},
    }),200);
    for (const payload of [user,claims(pair.id_token,1)]) {
      assert.equal(payload.sub,f.member.id);
      assert.equal(payload.email,email);
      assert.equal(payload.email_verified,email ? true : undefined);
    }
  }
  await check();
  const {rows:[address]}=await f.db.pool.query<{email:string}>(`INSERT INTO mail_verified_addresses(user_id,email)
    SELECT id,email FROM users WHERE id=$1 RETURNING email`,[f.member.id]);
  await check(address!.email);
  f.params.scope='openid profile read';
  await check();
});

test('OIDC key rotation preserves a legacy signer, prepublishes one successor and overlaps until old tokens expire',async t=>{
  const f=await oauthFixture(t);
  const jwks=async()=>(await response<{keys:(JsonWebKey & {kid:string})[]}>(await fetch(f.base+'/oauth/jwks'),200)).keys;

  // Recreate the pre-rotation key on disk in the module's original encrypted slot, then run the real migration.
  await f.db.pool.query('DROP TABLE IF EXISTS oauth_oidc_keys');
  await f.db.pool.query("DELETE FROM taskcup_migrations WHERE name='2213_oauth_oidc_keys.sql'");
  const {privateKey,publicKey}=await promisify(generateKeyPair)('rsa',{modulusLength:2048});
  const legacyRef={namespace:'oauth',reference:'oidc-signing-rs256'};
  await f.app.get(SecretStore).put(f.db.pool,legacyRef,privateKey.export({type:'pkcs8',format:'pem'}).toString());
  const {n,e}=publicKey.export({format:'jwk'});
  const legacyKid=createHash('sha256').update(JSON.stringify({e,kty:'RSA',n})).digest('base64url');
  await migrate(f.db.pool, undefined, {maintenance: true});
  const initial=await jwks();
  assert.deepEqual(initial.map(k=>k.kid),[legacyKid]);
  const command=()=>promisify(execFile)(join(__dirname,'../../../node_modules/.bin/tsx'),
    ['src/modules/oauth/rotate-oidc-key.ts'],{cwd:join(__dirname,'..'),timeout:30000});
  await Promise.all([command(),command()]);
  const published=await jwks();
  assert.equal(published.length,2,'rotation must prepublish exactly one successor across concurrent commands');
  const successor=published.find(k=>k.kid!==legacyKid)!;
  for (const key of published) assert.deepEqual(Object.keys(key).sort(),['alg','e','kid','kty','n','use']);

  async function signedWith(kid:string) {
    const {id_token}=await response<Tokens>(await f.exchange(await f.code()),200);
    assert.equal(claims(id_token,0).kid,kid);
    const [header,payload,signature]=id_token.split('.');
    const key=published.find(k=>k.kid===kid)!;
    assert.ok(verify('RSA-SHA256',Buffer.from(header+'.'+payload),createPublicKey({key,format:'jwk'}),Buffer.from(signature!,'base64url')));
  }
  await signedWith(legacyKid);
  await f.db.pool.query(`UPDATE oauth_oidc_keys SET
    sign_from=CASE WHEN kid=$1 THEN now()-interval '5 seconds' ELSE sign_from END,
    sign_until=CASE WHEN kid=$2 THEN now()-interval '5 seconds' ELSE sign_until END`,[successor.kid,legacyKid]);
  await signedWith(successor.kid);
  assert.deepEqual((await jwks()).map(k=>k.kid).sort(),[legacyKid,successor.kid].sort());
  await f.db.pool.query("UPDATE oauth_oidc_keys SET sign_until=now()-interval '6 minutes' WHERE kid=$1",[legacyKid]);
  assert.deepEqual((await jwks()).map(k=>k.kid),[successor.kid]);
  await f.app.get(OAuthRetention).purge();
  assert.equal((await f.app.get(SecretStore).metadata(f.db.pool,legacyRef)).configured,false);
  await signedWith(successor.kid);
});
