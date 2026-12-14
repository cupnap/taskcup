import assert from 'node:assert/strict';
import {createHmac,randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';

test('Windows SSO accepts a verified proxy assertion once and invalidates access on source revision changes',async t=>{
  const previousProxy = process.env.TRUSTED_PROXY_HOST;
  const previousKey = process.env.DIRECTORY_PROXY_HMAC_KEY;
  const secret = randomBytes(32);
  process.env.TRUSTED_PROXY_HOST = '127.0.0.1';
  process.env.DIRECTORY_PROXY_HMAC_KEY = secret.toString('base64url');
  t.after(()=>{
    if (previousProxy===undefined) delete process.env.TRUSTED_PROXY_HOST;
    else process.env.TRUSTED_PROXY_HOST = previousProxy;
    if (previousKey===undefined) delete process.env.DIRECTORY_PROXY_HMAC_KEY;
    else process.env.DIRECTORY_PROXY_HMAC_KEY = previousKey;
  });
  const f = await issueFixture(t);
  const person = f.outsider;
  const {rows:[source]} = await f.db.pool.query<{id:string}>(`INSERT INTO directory_sync_sources(name,provider,config,enabled)
    VALUES('Аутентификация Windows','ldap','{"kerberosRealm":"CORP.TEST","kerberosDomain":"example.test"}',true) RETURNING id`);
  await f.db.pool.query("UPDATE users SET email='ivan.petrov@example.test' WHERE id=$1",[person.id]);
  await f.db.pool.query(`INSERT INTO directory_sync_users(source_id,user_id,external_id,profile)
    VALUES($1,$2,'cn=Иван','{"username":"IVan","upn":"i.petrov@example.test"}')`,[source!.id,person.id]);

  const path = f.base+'/directory-sync/windows/'+source!.id;
  const headers = (principal:string,time=String(Math.floor(Date.now()/1000)))=>{
    const nonce = randomBytes(18).toString('base64url');
    const proof = createHmac('sha256',secret).update([source!.id,principal,time,nonce].join('\n')).digest('base64url');
    return {'x-taskcup-directory-principal':principal,'x-taskcup-directory-time':time,
      'x-taskcup-directory-nonce':nonce,'x-taskcup-directory-proof':proof};
  };
  const unsigned = headers('ivan@CORP.TEST');
  await response(await fetch(path,{headers:{...unsigned,'x-taskcup-directory-proof':'forged'},redirect:'manual'}),403);
  await response(await fetch(path,{headers:headers('ivan@OTHER.TEST'),redirect:'manual'}),403);
  const emailPrincipal = await fetch(path,{headers:headers('ivan.petrov@CORP.TEST'),redirect:'manual'});
  assert.equal(emailPrincipal.status,403,'an email local part is not a Windows identity');
  await response(await fetch(path,{headers:headers('ivan@CORP.TEST','100'),redirect:'manual'}),403);
  const valid = headers('ivan@CORP.TEST');
  const login = await fetch(path,{headers:valid,redirect:'manual'});
  assert.equal(login.status,303,login.headers.get('location')??'');
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  await response(await fetch(path,{headers:valid,redirect:'manual'}),403);
  const account = await response<{id:string}>(await fetch(f.base+'/profile',{headers:{cookie}}),200);
  assert.equal(account.id,person.id);

  const upn = await fetch(path,{headers:headers('I.PETROV@EXAMPLE.TEST'),redirect:'manual'});
  assert.equal(upn.status,303);
  const upnCookie = upn.headers.get('set-cookie')?.split(';')[0];
  assert.ok(upnCookie);
  assert.equal((await response<{id:string}>(await fetch(f.base+'/profile',{headers:{cookie:upnCookie}}),200)).id,person.id);
  await f.db.pool.query(`INSERT INTO directory_sync_users(source_id,user_id,external_id,profile)
    VALUES($1,$2,'cn=Другой','{"upn":"ivan@corp.test"}')`,[source!.id,f.viewer.id]);
  await response(await fetch(path,{headers:headers('ivan@CORP.TEST'),redirect:'manual'}),403);

  await f.db.pool.query('UPDATE directory_sync_sources SET enabled=false,revision=revision+1 WHERE id=$1',[source!.id]);
  await response(await fetch(f.base+'/profile',{headers:{cookie}}),401);
  await f.db.pool.query('UPDATE directory_sync_sources SET enabled=true,revision=revision+1 WHERE id=$1',[source!.id]);
  await response(await fetch(f.base+'/profile',{headers:{cookie}}),401);
});
