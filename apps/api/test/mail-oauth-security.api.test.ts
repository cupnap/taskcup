import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {Pool} from 'pg';
import {tokenHash} from '../src/core';
import {migrate} from '../src/migrate';
import {oauthFixture,type Tokens} from './fixtures/oauth';
import {response} from './issues-fixture';
import {createGreenmailAccount,greenmailHost,greenmailSmtpPort,readMailbox} from './fixtures/greenmail';
import {eventually} from './fixtures/mail-test';
import {withWebhookEnv} from './fixtures/webhooks';

test('OAuth consent, issuance, rotation, replay and revocation retain client attribution and deliver one private security notice',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:greenmailHost});
  const f=await oauthFixture(t);
  const smtp=await createGreenmailAccount();
  const inbox=await createGreenmailAccount();
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/admin/mail/smtp','PUT',{host:greenmailHost,port:greenmailSmtpPort,
    security:'tls',username:smtp.login,password:smtp.password,from:smtp.email}),200);
  const issued=await response<Tokens>(await f.exchange(await f.code()),200);
  await f.db.pool.query("UPDATE users SET password_hash='fixture',email=$2,language='en' WHERE id=$1",[f.member.id,inbox.email]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)',[f.member.id,inbox.email]);
  const rotate=()=>f.form('token',{grant_type:'refresh_token',refresh_token:issued.refresh_token});
  const next=await response<Tokens>(await rotate(),200);
  assert.equal((await f.form('revoke',{token:next.access_token})).status,200);
  assert.equal((await f.form('revoke',{token:next.access_token})).status,200);
  await f.db.pool.query("UPDATE oauth_refresh_tokens SET used_at=now()-interval '1 minute' WHERE token_hash=$1",
    [tokenHash(issued.refresh_token)]);
  assert.equal((await rotate()).status,400);
  assert.equal((await rotate()).status,400);
  const {rows}=await f.db.pool.query(`SELECT actor_id,oauth_client_id,object_name,event FROM audit_entries
    WHERE oauth_client_id=$1 ORDER BY at`,[f.clientId]);
  assert.deepEqual(rows.map(r=>r.event),['oauthConsent','oauthCodeIssued','oauthRotated','oauthRevoked','oauthReuseDetected']);
  assert.ok(rows.every(r=>r.actor_id===f.member.id && r.object_name==='Клиент склада'));
  const notice=await eventually(async()=>(await readMailbox(inbox)).find(m=>m.subject==='Taskcup revoked application access after refresh token reuse'),
    'Refresh token reuse notice did not reach the verified address');
  assert.ok(notice.text?.includes('application'));
  assert.equal((await f.db.pool.query("SELECT id FROM mail_delivery WHERE user_id=$1 AND security_kind='oauth-refresh-reuse'",[f.member.id])).rowCount,1);
  const audit=(await f.db.pool.query("SELECT * FROM audit_entries WHERE oauth_client_id=$1",[f.clientId])).rows;
  for(const secret of [issued.access_token,issued.refresh_token,next.access_token,next.refresh_token,f.secret]) {
    assert.ok(!JSON.stringify(audit).includes(secret));
    assert.ok(!notice.text?.includes(secret));
  }
});

test('client credentials issuance records service identity and client name',async t=>{
  const f=await oauthFixture(t,true);
  const issued=await response<Tokens>(await f.form('token',{grant_type:'client_credentials'}),200);
  assert.equal((await f.introspect(issued.access_token)).active,true);
  const {rows}=await f.db.pool.query("SELECT actor_id,via,object_name,event FROM audit_entries WHERE oauth_client_id=$1",[f.clientId]);
  assert.deepEqual(rows,[{actor_id:f.account,via:'service',object_name:'Клиент склада',event:'oauthMachineIssued'}]);
});

async function securityMailUpgrade(t: TestContext, before: string) {
  const url=new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin=new Pool({connectionString:url.href});
  const name='taskcup_case_'+randomUUID().replaceAll('-','');
  url.pathname='/'+name;
  const db=new Pool({connectionString:url.href});
  t.after(async()=>{
    await db.end();
    await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await admin.end();
  });
  await admin.query('CREATE DATABASE '+name);
  await migrate(db,before);
  const {rows:[person]}=await db.query<{id:string}>(
    "INSERT INTO users(name,email) VALUES('Инспектор Накладных','irina@example.test') RETURNING id");
  const enqueue=(kinds:string[])=>db.query<{id:string;security_kind:string}>(`INSERT INTO mail_delivery
    (user_id,security_kind,security_address_hash,security_address_verified_at)
    SELECT $1,kind,$2,CASE WHEN kind<>'invitation' THEN statement_timestamp() END
    FROM unnest($3::text[]) kind RETURNING id,security_kind`,[person!.id,tokenHash('irina@example.test'),kinds]);
  return {db,enqueue};
}

const oauthNotices=['oauth-refresh-reuse','oauth-code-reuse'];

test('queued OAuth security notices survive the invitation schema upgrade',async t=>{
  const {db,enqueue}=await securityMailUpgrade(t,'2655');
  const queued=await enqueue(oauthNotices);
  await migrate(db);
  const preserved=await db.query('SELECT id,security_kind FROM mail_delivery WHERE id=ANY($1::uuid[]) ORDER BY security_kind',
    [queued.rows.map(row=>row.id)]);
  assert.deepEqual(preserved.rows,queued.rows.sort((a,b)=>a.security_kind.localeCompare(b.security_kind)));
  assert.equal((await enqueue(['invitation'])).rowCount,1);
});

for (const [withOverlapMigration,scenario] of [
  [true,'databases with the original invitation constraint regain both OAuth notice kinds'],
  [false,'queued invitations survive first-time installation of the OAuth overlap migration'],
] as const) test(scenario,async t=>{
  const {db,enqueue}=await securityMailUpgrade(t,'2658');
  if (!withOverlapMigration) {
    await db.query('ALTER TABLE oauth_refresh_tokens DROP COLUMN rotation_nonce,DROP COLUMN rotated_scopes');
    await db.query("DELETE FROM taskcup_migrations WHERE name='2215_oauth_refresh_overlap.sql'");
  }
  await db.query(`ALTER TABLE mail_delivery DROP CONSTRAINT mail_delivery_security_kind_check,
    ADD CONSTRAINT mail_delivery_security_kind_check CHECK (security_kind IN (
      'password-reset','token-verification','new-device','password-changed','token-created','factor-changed','factor-reset',
      'sso-claimed','sso-released','sso-grace','invitation'))`);
  const invitation=await enqueue(['invitation']);
  await assert.rejects(enqueue(oauthNotices),{code:'23514',constraint:'mail_delivery_security_kind_check'});
  await migrate(db);
  assert.equal((await enqueue(oauthNotices)).rowCount,2);
  assert.deepEqual((await db.query('SELECT id,security_kind FROM mail_delivery WHERE id=$1',[invitation.rows[0]!.id])).rows,
    invitation.rows);
  await assert.rejects(enqueue(['invalid-notice']),{code:'23514',constraint:'mail_delivery_security_kind_check'});
});
