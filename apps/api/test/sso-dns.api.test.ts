import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {test,type TestContext} from 'node:test';
import {DomainRecheck} from '../src/modules/sso/dns';
import {issueFixture,response} from './issues-fixture';

type Domain = {id:string;name:string;verified:boolean;claimed:boolean;challenge:string;verificationExpiresAt:string|null};
async function setup(t:TestContext) {
  const previous = process.env.SSO_DNS_RESOLVER;
  const {address} = await lookup('dns-fixture',{family:4});
  process.env.SSO_DNS_RESOLVER=address+':5353';
  t.after(()=>{if(previous===undefined) delete process.env.SSO_DNS_RESOLVER; else process.env.SSO_DNS_RESOLVER=previous;});
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const path='/admin/sso/domains';
  const domain=await response<Domain>(await f.request(f.admin,path,'POST',{name:randomUUID()+'.example.test'}),201);
  assert.equal(domain.verificationExpiresAt,null);
  const control='http://dns-fixture:8053/_taskcup-verification.'+domain.name;
  const records=async (value:{records?:string[][];hold?:boolean;unavailable?:boolean})=>{
    assert.equal((await fetch(control,{method:'PUT',body:JSON.stringify(value)})).status,200);
  };
  t.after(async()=>{await fetch(control,{method:'DELETE'});});
  const verify=()=>f.request(f.admin,path+'/'+domain.id+'/verify','POST',{});
  return {...f,domain,control,path,verify,records};
}

test('DNS TXT verifies a split record and ignores unrelated TXT; concurrent domain deletion cannot reclaim it',async t=>{
  const f=await setup(t);
  await f.records({records:[['incorrect'],['wrong-','record']]});
  assert.equal((await f.verify()).status,409);
  const parts=[f.domain.challenge.slice(0,20),f.domain.challenge.slice(20)];
  await f.records({records:[['other=123'],parts]});
  const verified=await response<Domain>(await f.verify(),200);
  assert.ok(verified.verified);
  assert.equal(verified.claimed,false);
  await f.records({records:[parts],hold:true});
  const ongoing=f.verify();
  await fetch(f.control,{signal:AbortSignal.timeout(3000)});
  assert.equal((await f.request(f.admin,f.path+'/'+f.domain.id,'DELETE')).status,204);
  await f.records({records:[]});
  assert.equal((await ongoing).status,404);
});

test('DNS rechecks preserve claims through transient failures, renew restored TXT and unclaim after fourteen days',async t=>{
  const f=await setup(t);
  const id=f.domain.id;
  const worker=f.app.get(DomainRecheck);
  await f.records({records:[[f.domain.challenge]]});
  await response<Domain>(await f.verify(),200);
  const provider=(await f.db.pool.query<{id:string}>(`
    INSERT INTO sso_providers(name,protocol,enabled,jit,config) VALUES('SSO','oidc',true,false,'{}') RETURNING id`)).rows[0]!;
  await response(await f.request(f.admin,f.path+'/'+id,'PUT',{providerId:provider.id,approved:true,claimed:true}),200);
  const due=()=>f.db.pool.query('UPDATE sso_domains SET check_due_at=now() WHERE id=$1',[id]);
  const info=async()=> (await f.db.pool.query<{claimed:boolean;approved:boolean;provider_id:string|null;warning:boolean}>(
    'SELECT claimed,approved,provider_id,verification_expires_at IS NOT NULL AS warning FROM sso_domains WHERE id=$1',[id])).rows[0];
  const active={claimed:true,approved:true,provider_id:provider.id,warning:false};
  await f.records({unavailable:true,records:[]});
  await due();
  await worker.checkDue();
  assert.deepEqual(await info(),active);
  await f.records({records:[['unrelated']]});
  await f.db.pool.query(`UPDATE sso_domains SET check_lease=gen_random_uuid(),check_due_at=now()+interval '2 minutes'
    WHERE id=$1`,[id]);
  assert.equal(await worker.checkDue(),0);
  await due();
  const claims=await Promise.all([worker.checkDue(),worker.checkDue()]);
  assert.equal(claims[0]+claims[1],1);
  assert.deepEqual(await info(),{...active,warning:true});
  assert.ok((await f.db.pool.query(`SELECT FROM sso_domains WHERE id=$1 AND
    verification_expires_at BETWEEN now()+interval '14 days'-interval '10 seconds' AND now()+interval '14 days'`,[id])).rowCount);
  await f.records({records:[[f.domain.challenge]]});
  await due();
  await worker.checkDue();
  assert.deepEqual(await info(),active);
  await f.records({records:[]});
  await due();
  await worker.checkDue();
  await f.db.pool.query("UPDATE sso_domains SET verification_expires_at=now()-interval '1 day' WHERE id=$1",[id]);
  await f.records({unavailable:true,records:[]});
  await due();
  await worker.checkDue();
  assert.deepEqual(await info(),{...active,warning:true});
  await f.records({records:[]});
  await due();
  await worker.checkDue();
  assert.deepEqual(await info(),{claimed:false,approved:false,provider_id:null,warning:false});
  const audit=await f.db.pool.query<{route:string}>(
    "SELECT route FROM audit_entries WHERE via='system' AND object_id=$1 AND method='DNS' ORDER BY at,id",[id]);
  assert.deepEqual(audit.rows.map(row=>row.route),['sso/domain/expiring','sso/domain/restored','sso/domain/expiring','sso/domain/unverified']);
});
