import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {response} from './issues-fixture';
import {mailFixture,eventually} from './fixtures/mail-test';
import {createGreenmailAccount,readMailbox} from './fixtures/greenmail';
import {hashPassword} from '../src/modules/sessions';

test('managed and released accounts get localized notices; ownership grace reaches current administrators at their verified address',async t=>{
  const f=await mailFixture(t);
  const domain='department-'+randomUUID()+'.test';
  const inbox=await createGreenmailAccount('support@'+domain);
  const owner=await createGreenmailAccount();
  const hash=await hashPassword('Тестовая фраза без доступа к серверу');
  for (const [user,box,lang] of [[f.member,inbox,'ru'],[f.admin,owner,'en']] as const) {
    await f.db.pool.query('UPDATE users SET email=$2,password_hash=$3,language=$4 WHERE id=$1',[user.id,box.email,hash,lang]);
    await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)',[user.id,box.email]);
  }
  await f.db.pool.query('UPDATE users SET email=$2,password_hash=$3 WHERE id=$1',[f.viewer.id,'unverified@'+domain,hash]);
  await f.configureSmtp();
  const {rows:[row]}=await f.db.pool.query<{id:string}>(
    "INSERT INTO sso_domains(name,challenge,verified_at) VALUES ($1,'taskcup-domain-verification=test',now()) RETURNING id",[domain]);
  const id=row!.id;
  const settings='/admin/sso/domains/'+id;
  const claim=(claimed:boolean)=>f.request(f.admin,settings,'PUT',{claimed,providerId:null,approved:false});
  await response(await claim(true),200);
  const managed=await eventually(async()=> (await readMailbox(inbox)).find(m=>m.subject?.includes('под управлением')), 'claim notice never reached the verified mailbox',5000);
  assert.ok(managed.text?.includes(domain));
  const bell=await response<{items:{systemNotice?:string}[]}>(await f.request(f.member,'/notifications'),200);
  assert.ok(bell.items.some(n=>n.systemNotice==='sso.domain.claimed'));
  const unverified=await response<{items:{systemNotice?:string}[]}>(await f.request(f.viewer,'/notifications'),200);
  assert.ok(unverified.items.some(n=>n.systemNotice==='sso.domain.claimed'));
  assert.equal((await f.db.pool.query("SELECT 1 FROM mail_delivery WHERE user_id=$1 AND security_kind LIKE 'sso-%'",[f.viewer.id])).rowCount,0);
  await response(await claim(true),200);
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '1 hour'");
  await response(await claim(false),200);
  await eventually(async()=> (await f.db.pool.query("SELECT 1 FROM mail_delivery WHERE security_kind='sso-released' AND state='queued'")).rowCount || undefined,'release queued');
  // A re-claim before the worker resumes invalidates the earlier mail.
  await response(await claim(true),200);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await eventually(async()=> (await f.db.pool.query("SELECT 1 FROM mail_delivery WHERE security_kind='sso-released' AND state='skipped'")).rowCount || undefined,'superseded notice skipped');
  assert.ok(!(await readMailbox(inbox)).some(m=>m.subject?.includes('освобождена')));
  await f.db.transaction(async tx=>{
    await tx.client.query("UPDATE sso_domains SET verification_expires_at=now()+interval '14 days' WHERE id=$1",[id]);
    tx.publish({type:'sso.configuration.changed',payload:{kind:'domain',id}});
  });
  const grace=await eventually(async()=> (await readMailbox(owner)).find(m=>m.subject?.includes('domain verification')), 'admin DNS grace notice');
  assert.ok(grace.text?.includes(domain));
  assert.ok(!(await readMailbox(inbox)).some(m=>m.subject?.includes('DNS')));
  await response(await f.request(f.admin,settings,'DELETE'),204);
  const released=await eventually(async()=> (await readMailbox(inbox)).find(m=>m.subject?.includes('освобождена')), 'release notice after deletion');
  assert.ok(released.text?.includes(domain));
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '1 hour'");
  const {rows:[another]}=await f.db.pool.query<{id:string}>(
    "INSERT INTO sso_domains(name,challenge,verified_at) VALUES ($1,'taskcup-domain-verification=test',now()) RETURNING id",
    ['second-'+domain]);
  await f.db.transaction(async tx=>{
    await tx.client.query("UPDATE sso_domains SET verification_expires_at=now()+interval '14 days' WHERE id=$1",[another!.id]);
    tx.publish({type:'sso.configuration.changed',payload:{kind:'domain',id:another!.id}});
  });
  const queuedGrace=await eventually(async()=> (await f.db.pool.query<{id:string}>(
    "SELECT id FROM mail_delivery WHERE security_kind='sso-grace' AND state='queued' AND user_id=$1",[f.admin.id])).rows[0],
  'second grace notice queued');
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await eventually(async()=> (await f.db.pool.query("SELECT 1 FROM mail_delivery WHERE id=$1 AND state='skipped'",[queuedGrace.id])).rowCount || undefined,
    'revoked administrator cannot receive queued DNS warnings');
  assert.equal((await readMailbox(owner)).filter(m=>m.subject?.includes('domain verification')).length,1);
  const formerAdmin=await response<{items:{systemNotice?:string}[]}>(await f.request(f.admin,'/notifications'),200);
  assert.ok(!formerAdmin.items.some(n=>n.systemNotice==='sso.domain.grace'));
});
