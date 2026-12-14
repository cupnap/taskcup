import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createTestServer} from './harness';
import {SecretStore} from '../src/modules/secrets';

const rejected = '/login?sso=error&code=SSO_REJECTED';

function expectRedirect(result:Response,location:string) {
  assert.equal(result.status,303);
  assert.equal(result.headers.get('location'),location);
}

const issuer = 'https://oidc-fixture:9443';

test('OIDC authorization code flow, verified UserInfo, JIT group sync and consumable state (openid.net/specs/openid-connect-core-1_0.html#CodeFlowAuth)',async t=>{
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = 'oidc-fixture';
  t.after(()=>{if(previous === undefined) delete process.env.OUTBOUND_ALLOWLIST; else process.env.OUTBOUND_ALLOWLIST=previous;});
  const f = await createTestServer();
  t.after(f.close);
  const {rows:[provider]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO sso_providers(name,protocol,config,enabled,jit) VALUES ('Корпоративный вход','oidc',$1,true,true) RETURNING id",
    [{issuer,clientId:'taskcup',groupsAttribute:'groups'}]);
  const id = provider!.id;
  await f.db.pool.query("UPDATE sso_policy SET signup='public'");
  await f.app.get(SecretStore).put(f.db.pool,{namespace:'sso',reference:id},'local-test-client-secret');
  await f.db.pool.query(`WITH g AS (INSERT INTO permission_groups(name) VALUES ('Редакторы') RETURNING id)
    INSERT INTO sso_group_maps(provider_id,attribute,group_id) SELECT $1,'Редакторы',id FROM g`,[id]);
  async function start(providerId=id) {
    return fetch(f.base+'/sso/oidc/'+providerId+'/start',{method:'POST',headers:{origin:'http://taskcup.test','x-taskcup-request':'1'}});
  }
  const reauth = (cookie:string,returnTo='/admin/sso?section=policy') =>
    fetch(f.base+'/sso/oidc/'+id+'/reauth',{method:'POST',headers:{origin:'http://taskcup.test',
      'x-taskcup-request':'1','content-type':'application/json',cookie},body:JSON.stringify({returnTo})});
  async function prepare(scenario='normal',session?:string) {
    const result = session ? await reauth(session) : await start();
    assert.equal(result.status,session ? 200 : 201,await result.clone().text());
    const cookie = result.headers.get('set-cookie')!.split(';')[0]!;
    const {url} = await result.json() as {url:string};
    const authorization = new URL(url);
    assert.equal(authorization.origin,issuer);
    assert.ok(!url.includes('local-test-client-secret'));
    assert.equal(authorization.searchParams.get('redirect_uri'),'http://taskcup.test/api/sso/oidc/'+id+'/callback');
    if (session) {
      assert.equal(authorization.searchParams.get('prompt'),'login');
      assert.equal(authorization.searchParams.get('max_age'),'0');
    }
    authorization.searchParams.set('scenario',scenario);
    const redirect = await fetch(authorization,{redirect:'manual'});
    assert.equal(redirect.status,302);
    const callback = new URL(redirect.headers.get('location')!);
    const target = f.base.replace(/\/api$/,'')+callback.pathname+callback.search;
    return (browser=cookie,form=false)=>form ? fetch(target.split('?')[0]!,{
      method:'POST',body:callback.searchParams,headers:{cookie:browser},redirect:'manual',
    }) : fetch(target,{headers:{cookie:browser},redirect:'manual'});
  }
  const incomplete = await prepare();
  expectRedirect(await incomplete(''),rejected);
  const pair = await Promise.all([incomplete(),incomplete()]);
  assert.deepEqual(pair.map(res=>res.headers.get('location')).sort(),['/',rejected]);
  const success = pair.find(res=>res.headers.get('location')==='/')!;
  assert.equal(success.headers.get('location'),'/');
  const session = success.headers.getSetCookie().find(cookie=>cookie.startsWith('taskcup_session='))!.split(';')[0]!;
  const profile = await fetch(f.base+'/profile',{headers:{cookie:session}});
  assert.equal(profile.status,200);
  assert.equal((await profile.json() as {email:string}).email,'polina@example.test');
  const membership = () => f.db.pool.query("SELECT g.name FROM permission_group_members m JOIN permission_groups g ON g.id=m.group_id WHERE g.name='Редакторы'");
  assert.equal((await membership()).rowCount,1);
  assert.equal((await (await prepare('removed'))()).status,303);
  assert.equal((await membership()).rowCount,0);
  assert.equal((await (await prepare('userinfo'))()).status,303);
  assert.equal((await membership()).rowCount,1);
  expectRedirect(await (await prepare('unverified'))(),rejected);
  assert.equal((await (await prepare())(undefined,true)).status,303);
  const expired = await prepare();
  await f.db.pool.query("UPDATE sso_requests SET expires_at=now()-interval '10 minutes' WHERE provider_id=$1",[id]);
  expectRedirect(await expired(),rejected);
  expectRedirect(await (await prepare('expired-token'))(),rejected);
  expectRedirect(await (await prepare('unsigned-by-current-issuer'))(),rejected);
  const outage = await prepare('unavailable');
  expectRedirect(await outage(),'/login?sso=error&code=SSO_UNAVAILABLE');
  expectRedirect(await outage(),rejected);
  const cancelled = await prepare('cancelled');
  const cancellation = await cancelled();
  expectRedirect(cancellation,'/login?sso=error&code=SSO_CANCELLED');
  assert.equal(cancellation.headers.get('cache-control'),'no-store');
  assert.equal(cancellation.headers.get('referrer-policy'),'no-referrer');
  expectRedirect(await cancelled(),rejected);

  await t.test('OIDC sign-in under a depleted IP rule admits only a verified system administrator',async()=>{
    const role=(admin:boolean)=>f.db.pool.query("UPDATE users SET sysadmin=$1 WHERE email='polina@example.test'",[admin]);
    const policy=async (ip:{capacity:number;refillPerMinute:number}|null)=>{
      await role(true);
      const path=f.base+'/admin/api-limits';
      const {version}=await (await fetch(path,{headers:{cookie:session}})).json() as {version:number};
      const saved=await fetch(path,{method:'PUT',headers:{cookie:session,origin:'http://taskcup.test',
        'x-taskcup-request':'1','content-type':'application/json'},body:JSON.stringify({version,ip})});
      assert.equal(saved.status,200,await saved.text());
    };
    await policy({capacity:1,refillPerMinute:1});
    try {
      assert.equal((await fetch(f.base+'/status')).status,200);
      assert.equal((await fetch(f.base+'/status')).status,429);
      const discovery=await fetch(f.base+'/sso/discovery');
      assert.equal(discovery.status,200);
      assert.deepEqual((await discovery.json()).providers,[{id,name:'Корпоративный вход',protocol:'oidc'}]);
      await role(false);
      const ordinary=await (await prepare())();
      assert.equal(ordinary.status,429);
      assert.equal(ordinary.headers.get('RateLimit-Reason'),'taskcup-ip-based');
      assert.ok(!ordinary.headers.getSetCookie().some(cookie=>cookie.startsWith('taskcup_session=')));
      await role(true);
      const tampered=await prepare('unsigned-by-current-issuer');
      expectRedirect(await tampered(),rejected);
      const authenticated=await (await prepare())();
      expectRedirect(authenticated,'/');
      assert.equal(authenticated.headers.get('Retry-After'),null);
      assert.ok(authenticated.headers.getSetCookie().some(cookie=>cookie.startsWith('taskcup_session=')));
    } finally {
      await policy(null);
      await role(false);
    }
  });

  await t.test('OIDC WebSudo requires fresh authentication from the same IdP',async()=>{
    const verification = '/auth/admin/verify';
    assert.equal((await reauth(session)).status,403);
    await f.db.pool.query("UPDATE users SET sysadmin=true WHERE email='polina@example.test'");
    await f.db.pool.query('UPDATE account_security_policy SET admin_reauth_minutes=5');
    const request = (path:string) => fetch(f.base+path,{headers:{cookie:session}});
    const admin = () => request('/admin/sso/policy');
    assert.equal((await admin()).status,403);
    assert.deepEqual(await (await request(verification)).json(),{
      required:true,verified:false,provider:{id,protocol:'oidc',name:'Корпоративный вход'},
    });
    assert.equal((await reauth(session,'//another.example')).status,400);
    expectRedirect(await (await prepare('stale-auth',session))(),rejected);
    expectRedirect(await (await prepare('wrong-user',session))(),rejected);
    assert.equal((await admin()).status,403);
    const fresh = await prepare('normal',session);
    const elevated = await fresh();
    expectRedirect(elevated,'/admin/sso?section=policy');
    assert.ok(!elevated.headers.getSetCookie().some(cookie=>cookie.startsWith('taskcup_session=')));
    expectRedirect(await fresh(),rejected);
    assert.equal((await admin()).status,200);
    const demoted = await prepare('normal',session);
    await f.db.pool.query("UPDATE users SET sysadmin=false WHERE email='polina@example.test'");
    expectRedirect(await demoted(),rejected);
    assert.equal((await admin()).status,403);
    await f.db.pool.query('UPDATE account_security_policy SET admin_reauth_minutes=0');
  });
  await t.test('delegated product administrators can re-verify through OIDC until their grant is removed', async () => {
    await f.db.pool.query(`WITH g AS (INSERT INTO permission_groups(name) VALUES ('Администраторы продукта') RETURNING id),
      membership AS (
        INSERT INTO permission_group_members(group_id,user_id)
        SELECT g.id,u.id FROM g CROSS JOIN users u WHERE u.email='polina@example.test'
      ) INSERT INTO directory_global_grant_groups(action,group_id)
      SELECT 'permission-directory.product.admin',g.id FROM g`);
    await f.db.pool.query('UPDATE account_security_policy SET admin_reauth_minutes=5');
    await f.db.pool.query('UPDATE sessions SET admin_verified_until=NULL');
    const headers = {cookie:session};
    const schemes = () => fetch(f.base+'/permissions/schemes',{headers});
    assert.equal((await schemes()).status,403);
    expectRedirect(await (await prepare('normal',session))(),'/admin/sso?section=policy');
    assert.equal((await schemes()).status,200);
    assert.equal((await fetch(f.base+'/admin/sso/policy',{headers})).status,403);
    const waiting = await prepare('normal',session);
    await f.db.pool.query("DELETE FROM directory_global_grant_groups WHERE action='permission-directory.product.admin'");
    expectRedirect(await waiting(),rejected);
    assert.equal((await schemes()).status,403);
    await f.db.pool.query('UPDATE account_security_policy SET admin_reauth_minutes=0');
  });
  const oldConfig = await prepare();
  await f.db.pool.query('UPDATE sso_providers SET revision=revision+1 WHERE id=$1',[id]);
  expectRedirect(await oldConfig(),rejected);
  const suspended = await prepare();
  await f.db.pool.query("UPDATE users SET active=false WHERE email='polina@example.test'");
  expectRedirect(await suspended(),rejected);
  assert.equal((await start('junk')).status,400);
  const malformed = await fetch(f.base+'/sso/oidc/'+id+'/start',{method:'POST',body:JSON.stringify({remember:'?' }),
    headers:{origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'}});
  assert.equal(malformed.status,400);
  assert.equal((await start('55555555-5555-4555-a555-555555555555')).status,404);
});
