import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {issueFixture,response} from './issues-fixture';
import {withWebhookEnv} from './fixtures/webhooks';

test('network recovery admits administrators, reports the bypass and resets only the IP policy',async t=>{
  withWebhookEnv(t,{IP_ALLOWLIST_BYPASS:'1'});
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("UPDATE policy_settings SET ip_allowlist='{192.0.2.8}',outgoing_domains='{example.test}'");
  const status='/admin/policies/network-status';
  assert.equal((await f.request(f.admin,'/policies/admission')).status,204);
  assert.deepEqual(await response(await f.request(f.admin,status),200),{bypassed:true});
  assert.equal((await f.request(f.member,status)).status,403);
  const uptime=t.mock.method(process,'uptime',()=>15*60);
  assert.equal((await f.request(f.admin,'/policies/admission')).status,403,'emergency access expires after 15 minutes');
  uptime.mock.restore();
  delete process.env.IP_ALLOWLIST_BYPASS;
  assert.equal((await f.request(f.admin,'/policies/admission')).status,403);
  await promisify(execFile)(process.execPath,['--import','tsx','src/modules/policies/reset-ip-allowlist.ts']);
  const deadline=Date.now()+8000;
  while ((await f.request(f.admin,status)).status===403 && Date.now()<deadline)
    await new Promise(resolve=>setTimeout(resolve,50));
  assert.deepEqual(await response(await f.request(f.admin,status),200),{bypassed:false});
  const {rows:[settings]}=await f.db.pool.query('SELECT version,ip_allowlist,outgoing_domains FROM policy_settings');
  assert.deepEqual(settings,{version:3,ip_allowlist:[],outgoing_domains:['example.test']});
  assert.equal((await f.db.pool.query("SELECT FROM outbox_events WHERE type='policies.settings.changed' AND payload->>'version'='3'")).rowCount,1);
});

test('trusted proxy accepts hex-mapped IPv4 and mapped CIDRs on admission and save',async t=>{
  withWebhookEnv(t,{TRUSTED_PROXY_HOST:'localhost'});
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("UPDATE policy_settings SET ip_allowlist='{203.0.113.0/24}'");
  const headers={'x-forwarded-for':'::ffff:cb00:7105',cookie:f.admin.cookie,origin:'http://taskcup.test',
    'x-taskcup-request':'1','content-type':'application/json'};
  const path=f.base+'/admin/policies';
  const settings=await response<object>(await fetch(path,{headers}),200);
  assert.equal((await fetch(f.base+'/health')).status,200);
  assert.equal((await fetch(f.base+'/policies/admission',{headers:{'x-forwarded-for':'2002:cb00:7105::1'}})).status,403);
  assert.equal((await fetch(f.base+'/policies/admission',{headers:{'x-forwarded-for':'::ffff:203.0.113.5'}})).status,204);
  const save=(ipAllowlist:string[])=>fetch(path,{method:'PUT',headers,body:JSON.stringify({...settings,ipAllowlist})});
  assert.equal((await save(['::ffff:c000:0200/120'])).status,409);
  assert.equal((await save(['::ffff:0:0/96'])).status,200);
  for (const [ip,expected] of [['192.0.2.1',204],['::ffff:c000:201',204],['2001:db8::1',403]] as const) {
    const res=await fetch(f.base+'/policies/admission',{headers:{'x-forwarded-for':ip}});
    assert.equal(res.status,expected,ip);
  }
});

test('warm empty allowlist serves concurrent admission requests without policy queries',async t=>{
  const f=await issueFixture(t);
  const path=f.base+'/policies/admission';
  assert.equal((await fetch(path)).status,204);
  const calls=t.mock.method(f.db.pool,'query');
  const replies=await Promise.all(Array.from({length:20},()=>fetch(path)));
  assert.ok(replies.every(reply=>reply.status===204));
  const queries=calls.mock.calls.filter(call=>String(call.arguments[0]).includes('policy_settings'));
  assert.equal(queries.length,0);
});

test('issue readers can read project classification with the same visibility as TQL',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query("UPDATE projects SET classification='restricted' WHERE id=$1",[f.main.id]);
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['role:admin'] WHERE action='project.settings.view'");
  await response(await f.request(f.admin,f.list,'POST',{title:'Маркировка договора'}),201);
  const path='/projects/'+f.main.id+'/classification';
  assert.deepEqual(await response(await f.request(f.viewer,path),200),{classification:'restricted',levels:['public','internal','confidential','restricted']});
  const q=new URLSearchParams({q:'classification = restricted ORDER BY classification'});
  assert.equal((await response<{count:number}>(await f.request(f.viewer,'/query/search?'+q),200)).count,1);
  const hidden=await f.request(f.outsider,path);
  const absent=await f.request(f.outsider,'/projects/'+randomUUID()+'/classification');
  assert.equal(hidden.status,404);
  assert.deepEqual(await hidden.json(),await absent.json());
  assert.equal((await f.request(f.viewer,path,'PUT',{classification:'internal'})).status,403);
});

test('version reconciliation enforces a committed network change even if no event reaches the replica',async t=>{
  const f=await issueFixture(t);
  const path=f.base+'/policies/admission';
  assert.equal((await fetch(path)).status,204);
  await f.db.pool.query("UPDATE policy_settings SET ip_allowlist='{192.0.2.8}'");
  const deadline=Date.now()+7000;
  while(Date.now()<deadline && (await fetch(path)).status===204)
    await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal((await fetch(path)).status,403);
});
