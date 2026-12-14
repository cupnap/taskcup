import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {io} from 'socket.io-client';
import type {DeliveredEvent,Issue,SubscriptionReply} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';

// Review probes: verify the same visibility decision across public read channels.
test('public reads omit hidden issues, private projects and contact details across API and TQL',async t=>{
  const f=await issueFixture(t);
  const restricted=await f.project('PRIV');
  const pub=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Открытая задача',assigneeId:f.admin.id}),201);
  const hidden=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Закрытое соглашение',assigneeId:f.member.id}),201);
  const privateIssue=await response<Issue>(await f.request(f.admin,'/projects/'+restricted.id+'/issues','POST',{title:'Закрытый бюджет'}),201);
  const level=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Финансы',principals:['role:admin'],
  }),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level.id,hidden.id]);
  const {rows:[scheme]}=await f.db.pool.query("INSERT INTO permission_schemes(name) VALUES ('Гостевой просмотр') RETURNING id");
  await f.db.pool.query(`INSERT INTO permission_rules SELECT $1,r.action,CASE WHEN r.action=ANY($3) THEN array_append(r.principals,'anyone')
    ELSE r.principals END FROM permission_rules r JOIN projects p ON p.permission_scheme_id=r.scheme_id WHERE p.id=$2`,
    [scheme.id,f.main.id,['project.view','issue.view','board.view','issue.create']]);
  await f.db.pool.query('UPDATE projects SET permission_scheme_id=$1 WHERE id=$2',[scheme.id,f.main.id]);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  const issue='/issues/'+pub.key,project='/projects/'+f.main.id;
  for (const target of [hidden,privateIssue])
    await response(await f.request(f.admin,issue+'/links','POST',{type:'relates',targetKey:target.key}),201);
  await response(await f.request(f.admin,issue+'/comments','POST',{body:'Доступное расписание'}),201);
  const anon=(path:string)=>fetch(f.base+path);
  for(const path of [issue,issue+'/links',issue+'/history',issue+'/activity',issue+'/comments',issue+'/watchers',issue+'/properties',
    '/projects',project,project+'/issue-options','/dashboards','/query/filters','/query/suggestions?field=project',
    '/query/suggestions?field=reporter','/query/suggestions?field=assignee']) {
    const result=await anon(path);
    assert.equal(result.status,200,path);
    const body=await result.text();
    for (const value of [hidden.key,privateIssue.key,hidden.title,privateIssue.title,'@example.test'])
      assert.equal(body.includes(value),false,path);
  }
  for (const path of [project+'/permission-levels',project+'/members',issue+'/development','/profile'])
    assert.equal((await anon(path)).status,401,path);
  const searchPath=(q:string)=>'/query/search?'+new URLSearchParams({q});
  const search=(q:string)=>anon(searchPath(q));
  const assigned=(id:string)=>'assignee = "'+id+'"';
  for(const q of ['project = PRIV','project = NOPE','key = '+privateIssue.key,'key = NOPE-9','text ~ "Закрытое"',
    'classification = restricted','key = '+hidden.key+' AND '+assigned(f.admin.id)]){
    assert.equal((await response<{count:number}>(await search(q),200)).count,0,q);
  }
  const guest=(q:string)=>f.request(f.viewer,searchPath(q));
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2)',[f.viewer.id,f.main.id]);
  for (const read of [search,guest]) {
    const {items}=await response<{items:{key:string}[]}>(await read(assigned(f.admin.id)),200);
    assert.deepEqual(items.map(i=>i.key),[pub.key]);
  }
  // The guest knows the project roster, but cannot see the only issue assigned to this member.
  assert.equal((await response<{count:number}>(await guest(assigned(f.member.id)),200)).count,0);
  const missing=randomUUID();
  for (const [read,ids] of [[search,[f.member.id,missing]],[guest,[f.outsider.id,missing]]] as const) {
    for (const id of ids) {
      const {error}=await response<{error:{code:string;details:{reason:string}}}>(await read(assigned(id)),400);
      assert.equal(error.code,'TQL_INVALID');
      assert.equal(error.details.reason,'unknownValue');
    }
  }
  assert.deepEqual((await response<{items:{key:string}[]}>(await search('ORDER BY classification'),200)).items.map(i=>i.key),[pub.key]);
  for(const q of ['', 'project = SHIP']) {
    const csv=await anon('/query/export?'+new URLSearchParams({q}));
    assert.equal(csv.status,200);
    const text=await csv.text();
    assert.ok(text.includes(pub.key));
    assert.ok(!text.includes(privateIssue.key) && !text.includes(hidden.key));
  }
  const rule={name:'Архив договоров',blocks:['export'],projectIds:[],exceptProjectIds:[],classifications:[]};
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([rule])]);
  for(const csv of [await anon('/query/export'),await f.request(f.admin,'/query/export')])
    assert.equal((await response<{error:{code:string}}>(csv,403)).error.code,'POLICIES_EXPORT_DENIED');
  assert.equal((await anon('/query/search?columns=key,title')).status,200);
  for(const [a,b] of [['/projects/'+restricted.id,'/projects/'+randomUUID()],['/issues/'+privateIssue.key,'/issues/PRIV-999']]){
    const found=await anon(a!),absent=await anon(b!);
    assert.equal(found.status,404);
    assert.deepEqual(await response(absent,404),await found.json());
  }
});

test('live visitor subscription is removed when access is withdrawn and disconnects on network policy change',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action IN ('project.view','issue.view')");
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  const socket=io(new URL(f.base).origin,{autoConnect:false,reconnection:false,transports:['websocket'],extraHeaders:{origin:'http://taskcup.test'}});
  t.after(()=>{socket.disconnect();});
  await new Promise<void>((resolve,reject)=>socket.once('connect',resolve).once('connect_error',reject).connect());
  const join=():Promise<SubscriptionReply>=>socket.timeout(3000).emitWithAck('project.subscribe',{projectId:f.main.id});
  assert.deepEqual(await join(),{ok:true});
  const received:DeliveredEvent[]=[];
  socket.on('project.event',(message:DeliveredEvent)=>received.push(message));
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'anyone')");
  await response(await f.request(f.admin,f.list,'POST',{title:'Внутренний рейс'}),201);
  assert.ok('error' in await join());
  await f.db.transaction(async ({client,publish})=>{
    const {rows:[policy]}=await client.query("UPDATE policy_settings SET ip_allowlist='{192.0.2.8}' RETURNING version");
    publish({type:'policies.settings.changed',payload:{version:policy.version}});
  });
  const deadline=Date.now()+5000;
  while(socket.connected && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(socket.connected,false);
  assert.ok(received.every(event=>event.type==='permissions.changed'));
});
