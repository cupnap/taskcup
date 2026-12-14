import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';

test('domain routing, managed accounts and invite restrictions follow verified exact domains and current access', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const path = '/admin/sso/domains';
  const req = (p:string,method='GET',body?:unknown) => f.request(f.admin,p,method,body);
  assert.equal((await f.request(f.member,path)).status,403);
  assert.equal((await req(path,'POST',{name:'bad/path'})).status,400);
  const domain = await response<{id:string;name:string;challenge:string}>(await req(path,'POST',{name:'Taskcup.TEST'}),201);
  assert.equal(domain.name,'taskcup.test');
  assert.ok(domain.challenge.length>30);
  const id = domain.id;
  const set = (approved:boolean) => req(path+'/'+id,'PUT',{providerId:null,approved,claimed:true});
  assert.equal((await set(true)).status,409);
  assert.equal((await req(path+'/5de959b7-6fdb-4da4-96f2-7ec836758b76/verify','POST',{})).status,404);
  await f.db.pool.query('UPDATE sso_domains SET verified_at=now() WHERE id=$1',[id]);
  assert.equal((await req(path+'/'+id,'PUT',{approved:true,providerId:null})).status,400);
  assert.equal((await set(true)).status,200);
  await f.db.pool.query("UPDATE users SET email='tester@taskcup.test' WHERE id=$1",[f.member.id]);
  const accounts = await response<{items:{id:string}[]}>(await req('/admin/sso/accounts'),200);
  assert.ok(accounts.items.some(row=>row.id===f.member.id));
  assert.deepEqual(await response(await f.request(f.member,'/profile/sso'),200),{managed:true,domain:'taskcup.test'});
  assert.deepEqual(await response(await f.request(f.viewer,'/profile/sso'),200),{managed:false,domain:null});
  await req('/admin/sso/policy','PUT',{signup:'approved',restrictInvites:true,requireSsoGroupIds:[]});
  const invite = (email:string) => req('/invites','POST',{email,name:'Александра Лим'});
  assert.equal((await invite('a@sub.taskcup.test')).status,403);
  assert.equal((await invite('a@taskcup.test')).status,201);
  assert.equal((await req(path+'/'+id,'DELETE')).status,204);
  assert.equal((await invite('b@taskcup.test')).status,403);
});

test('managed directory filters by name or email and sorts with signed cursors; search never includes unclaimed domains',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("INSERT INTO sso_domains(name,challenge,verified_at,claimed) VALUES('team.test','test',now(),true)");
  await f.db.pool.query(`INSERT INTO users(name,email)
    SELECT 'Марина '||i,'test'||lpad(i::text,4,'0')||'@team.test' FROM generate_series(1,1000) i`);
  const path='/admin/sso/accounts?q='+encodeURIComponent('марина')+'&order=email&direction=desc&limit=1';
  const page = (url:string) => f.request(f.admin,url).then(res=>response<{items:{email:string}[];nextCursor:string}>(res,200));
  const first=await page(path);
  assert.equal(first.items[0]?.email,'test1000@team.test');
  const next=await page(path+'&cursor='+first.nextCursor);
  assert.equal(next.items[0]?.email,'test0999@team.test');
  assert.equal((await page('/admin/sso/accounts?q=1000@team')).items.length,1);
  assert.equal((await page('/admin/sso/accounts?q=example.test')).items.length,0);
  assert.equal((await f.request(f.admin,'/admin/sso/accounts?order=unknown')).status,400);
});

test('an approved partner domain permits invitations and signup without taking ownership of partner accounts',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const path='/admin/sso/domains';
  const domain=await response<{id:string;verified:boolean;claimed:boolean;approved:boolean}>(
    await f.request(f.admin,path,'POST',{name:'partner.example',approved:true}),201);
  assert.deepEqual([domain.verified,domain.claimed,domain.approved],[false,false,true]);
  await response(await f.request(f.admin,'/admin/sso/policy','PUT',{signup:'approved',restrictInvites:true,requireSsoGroupIds:[]}),200);
  await response(await f.request(f.admin,'/invites','POST',{name:'Ирина',email:'team@partner.example'}),201);
  await response(await f.request(f.admin,'/sso/signup/captcha','POST',{email:'guest@partner.example'}),201);
  await response(await f.request(f.admin,path+'/'+domain.id,'PUT',{claimed:true,providerId:null,approved:true}),409);
  await response(await f.request(f.admin,path+'/'+domain.id,'PUT',{claimed:false,providerId:null,approved:false}),200);
  await response(await f.request(f.admin,'/sso/signup/captcha','POST',{email:'guest@partner.example'}),403);
});
