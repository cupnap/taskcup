import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {io} from 'socket.io-client';
import type {CustomFieldDefinition, DeliveredEvent, Issue, Page, QueryIssue, SubscriptionReply} from '@taskcup/shared';
import {issuedChallenge,solveChallenge} from './fixtures/login-proof';
import {issueFixture,response} from './issues-fixture';

test('a visitor reads granted issues through lists, TQL, board, attachment and realtime until coverage changes',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Доступный маршрут'}),201);
  const board=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/boards','POST',{
    name:'Открытая диспетчерская',kind:'kanban',
  }),201);
  const binary=new FormData();
  binary.append('file',new Blob(['Расписание']),'план.txt');
  const attachment=await response<{id:string}>(await fetch(f.base+'/issues/'+issue.key+'/attachments',{
    method:'POST',headers:{origin:'http://taskcup.test',cookie:f.admin.cookie,'x-taskcup-request':'1'},body:binary,
  }),201);
  const hidden=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Договор с подрядчиком'}),201);
  const level=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Финансы',principals:['role:admin'],
  }),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level.id,hidden.id]);
  const anon=(path:string)=>fetch(f.base+path);
  assert.equal((await anon('/projects')).status,401);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action IN ('project.view','issue.view','board.view')");
  assert.equal((await anon('/projects/'+f.main.id)).status,200);
  assert.equal((await fetch(f.base+f.list,{headers:{cookie:'taskcup_session=invalid'}})).status,401);
  assert.equal((await anon('/profile')).status,401);
  for (const path of [f.list,'/query/search','/boards/'+board.id+'/cards']) {
    const page=await response<Page<{id:string}>>(await anon(path),200);
    assert.deepEqual(page.items.map(item=>item.id),[issue.id],path);
  }
  assert.equal((await anon('/issues/'+hidden.key)).status,404);
  const file='/issues/'+issue.key+'/attachments/'+attachment.id;
  assert.equal(await (await anon(file)).text(),'Расписание');
  const socket=io(new URL(f.base).origin,{transports:['websocket'],extraHeaders:{origin:'http://taskcup.test'},autoConnect:false,reconnection:false});
  t.after(()=>{socket.disconnect();});
  await new Promise<void>((resolve,reject)=>{socket.once('connect',resolve).once('connect_error',reject).connect();});
  const join=():Promise<SubscriptionReply>=>socket.timeout(3000).emitWithAck('project.subscribe',{projectId:f.main.id});
  assert.deepEqual(await join(),{ok:true});
  const event=new Promise<DeliveredEvent>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Missing permission invalidation')),3000);
    socket.on('project.event',(value:DeliveredEvent)=>{
      if (value.type==='permissions.changed' || value.type==='project.member.changed') {clearTimeout(timer);resolve(value);}
    });
  });
  await f.db.transaction(async tx=>{
    tx.publish({type:'project.member.changed',payload:{projectId:f.main.id,userId:f.viewer.id,role:'viewer'}});
  });
  assert.deepEqual((await event).payload,{projectId:f.main.id});
  const rule={name:'Внутренний контур',blocks:['anonymous'],projectIds:[f.main.id],exceptProjectIds:[],classifications:[]};
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([rule])]);
  assert.ok('error' in await join());
  assert.equal((await anon(file)).status,404);
  assert.equal((await anon('/projects/'+f.main.id)).status,404);
  const hiddenBoard=await anon('/boards/'+board.id);
  const absentBoard=await anon('/boards/'+randomUUID());
  assert.equal(hiddenBoard.status,404);
  assert.deepEqual(await hiddenBoard.json(),await absentBoard.json());
  assert.equal((await response<Page<Issue>>(await anon('/query/search'),200)).items.length,0);
  assert.equal((await f.request(f.viewer,file)).status,200);
});

test('guest reassignment confines role, authenticated and issue-author grants to the assigned project',async t=>{
  const f=await issueFixture(t);
  const second=await f.project('DEPOT');
  const path='/projects/'+second.id+'/issues';
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[second.id,f.member.id]);
  const old=await response<Issue>(await f.request(f.member,path,'POST',{title:'Приём на терминале'}),201);
  await f.db.pool.query("UPDATE permission_rules SET principals=principals||ARRAY['authenticated','author'] WHERE action='issue.view'");
  await f.db.pool.query('INSERT INTO policy_guests VALUES($1,$2)',[f.member.id,f.main.id]);
  assert.equal((await f.request(f.member,'/issues/'+old.key)).status,404);
  assert.equal((await f.request(f.member,'/projects/'+second.id)).status,404);
  assert.equal((await f.request(f.member,path,'POST',{title:'Черновик'})).status,404);
  assert.deepEqual((await response<Page<Issue>>(await f.request(f.member,'/query/search'),200)).items,[]);
  assert.equal((await f.request(f.member,f.list)).status,200);
  await f.db.pool.query('UPDATE policy_guests SET project_id=$1 WHERE user_id=$2',[second.id,f.member.id]);
  assert.equal((await f.request(f.member,'/issues/'+old.key)).status,200);
  assert.equal((await f.request(f.member,f.list)).status,404);
});

test('public dashboards and saved filters can be shared and withdrawn; signed-in shares stay private to visitors',async t=>{
  const f=await issueFixture(t);
  for (const [path,extra] of [['/dashboards',{}],['/query/filters',{q:''}]] as const) {
    const create=(kind:string)=>f.request(f.member,path,'POST',{name:'Расписание смен',share:{kind},...extra});
    const read=(id:string)=>fetch(f.base+path+'/'+id);
    await f.db.pool.query("UPDATE policy_settings SET anonymous=false,data_rules='[]'");
    assert.equal((await create('public')).status,403);
    await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
    const {id}=await response<{id:string}>(await create('public'),201);
    const all=await response<{id:string}>(await create('all'),201);
    assert.equal((await read(id)).status,200);
    assert.equal((await read(all.id)).status,404);
    const rule={name:'Защита ссылок',blocks:['publicLinks'],projectIds:[],exceptProjectIds:[],classifications:[]};
    await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([rule])]);
    assert.equal((await read(id)).status,404);
    assert.equal((await f.request(f.member,path+'/'+id)).status,200);
  }
});

test('anonymous creation requires an explicit grant and leaves no active login or shared watcher',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action IN ('project.view','issue.view')");
  const submit=(captcha?:unknown)=>fetch(f.base+f.list,{method:'POST',
    headers:{origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},
    body:JSON.stringify({title:'Остановка грузового рейса',captcha})});
  assert.equal((await submit()).status,403);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action='issue.create'");
  const challenge=await fetch(f.base+f.list+'/captcha',{method:'POST',
    headers:{origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},body:'{}'});
  const created=await response<Issue>(await submit(await solveChallenge(await issuedChallenge(challenge))),201);
  assert.ok(created.key);
  const {rows}=await f.db.pool.query('SELECT u.active,u.password_hash FROM issues i JOIN users u ON u.id=i.author_id WHERE i.id=$1',[created.id]);
  assert.deepEqual(rows,[{active:false,password_hash:null}]);
  assert.equal((await f.db.pool.query('SELECT FROM issue_watchers w JOIN users u ON u.id=w.user_id WHERE w.issue_id=$1 AND u.anonymous_author',[created.id])).rowCount,0);
  const boot=await response<{visitorId:string}>(await fetch(f.base+'/auth/setup'),200);
  assert.ok(boot.visitorId);
  assert.equal((await response<{visitorId?:string}>(await f.request(f.viewer,'/auth/setup'),200)).visitorId,undefined);
});

test('project-bound public links follow coverage and exceptions independently across projects',async t=>{
  const f=await issueFixture(t);
  const other=await f.project('DEPOT');
  await f.db.pool.query("UPDATE policy_settings SET anonymous=true");
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action='project.view'");
  for (const [path,extra] of [['/dashboards',{}],['/query/filters',{q:'project = SHIP'}]] as const) {
    const share=(id:string)=>f.request(f.admin,path,'POST',{name:'Приёмная',share:{kind:'public',id},...extra});
    const read=(id:string)=>fetch(f.base+path+'/'+id);
    await f.db.pool.query("UPDATE policy_settings SET data_rules='[]'");
    const first=await response<{id:string}>(await share(f.main.id),201);
    const second=await response<{id:string}>(await share(other.id),201);
    const rule={name:'Согласование публикаций',blocks:['publicLinks'],projectIds:[],exceptProjectIds:[other.id],classifications:[]};
    await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([rule])]);
    assert.equal((await read(first.id)).status,404);
    assert.equal((await read(second.id)).status,200);
    assert.equal((await share(f.main.id)).status,403);
  }
});

test('a guest cannot create an outside project or become a site administrator',async t=>{
  const f=await issueFixture(t);
  const flag=process.env.PROJECT_CREATE_FOR_ALL_USERS;
  t.after(()=>{if (flag===undefined) delete process.env.PROJECT_CREATE_FOR_ALL_USERS; else process.env.PROJECT_CREATE_FOR_ALL_USERS=flag;});
  process.env.PROJECT_CREATE_FOR_ALL_USERS='true';
  await f.db.pool.query('INSERT INTO policy_guests VALUES($1,$2)',[f.member.id,f.main.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  assert.equal((await f.request(f.member,'/projects','POST',{key:'GUEST',name:'Закрытая сеть'})).status,403);
  assert.equal((await f.request(f.admin,'/users/'+f.member.id,'PATCH',{sysadmin:true})).status,409);
});

test('visitors cannot inherit reporter or assignee rights from another visitor or save shared preferences',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action IN ('project.view','issue.view','issue.create')");
  const guest=(path:string,method='GET',body?:unknown)=>fetch(f.base+path,{method,headers:{origin:'http://taskcup.test','x-taskcup-request':'1',
    'content-type':'application/json'},body:body===undefined ? undefined : JSON.stringify(body)});
  const captcha=await solveChallenge(await issuedChallenge(await guest(f.list+'/captcha','POST',{})));
  const created=await response<Issue>(await guest(f.list,'POST',{title:'Открытый запрос',captcha}),201);
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['author','assignee'] WHERE action='issue.view'");
  assert.equal((await guest('/issues/'+created.key)).status,404);
  assert.equal((await response<Page<Issue>>(await guest('/query/search'),200)).items.length,0);
  assert.equal((await guest('/dashboards/default','PUT',{id:null})).status,401);
  const filter=await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{name:'Отбор',q:'',share:{kind:'public'}}),201);
  assert.equal((await guest('/query/filters/'+filter.id,'PATCH',{subscribed:true})).status,401);
});

test('public filter results and dashboard widgets keep broad TQL within their published project',async t=>{
  const f=await issueFixture(t);
  const other=await f.project('RAIL');
  const visible=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Открытая накладная'}),201);
  await response(await f.request(f.admin,'/projects/'+other.id+'/issues','POST',{title:'Архив поездов'}),201);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action IN ('project.view','issue.view')");
  const rule={name:'Архив отдельно',blocks:['publicLinks'],projectIds:[other.id],exceptProjectIds:[],classifications:[]};
  await f.db.pool.query("UPDATE policy_settings SET anonymous=true,data_rules=$1",[JSON.stringify([rule])]);
  const share={kind:'public',id:f.main.id};
  const {id:filterId}=await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{name:'Все рейсы',q:'',share}),201);
  const {id}=await response<{id:string}>(await f.request(f.admin,'/dashboards','POST',{name:'Все рейсы',share,
    widgets:[{id:randomUUID(),column:0,kind:'results',fields:['key','title'],source:{kind:'tql',q:''}}]}),201);
  const visitor=(path:string)=>fetch(f.base+path);
  assert.equal((await response<{count:number}>(await visitor('/query/search'),200)).count,2);
  const page=await response<Page<Issue>>(await visitor('/query/search?filterId='+filterId),200);
  assert.deepEqual(page.items.map(i=>i.id),[visible.id]);
  const csv=await visitor('/query/export?filterId='+filterId);
  assert.equal(csv.status,200);
  const contents=await csv.text();
  assert.ok(contents.includes(visible.key));
  assert.ok(!contents.includes('RAIL-1'));
  const data=await response<{widgets:{rows:{key:string}[];searchQuery:string}[];projectIds:string[]}>(await visitor('/dashboards/'+id+'/data'),200);
  const drilldown=await response<Page<Issue>>(await visitor('/query/search?'+new URLSearchParams({q:data.widgets[0]!.searchQuery})),200);
  assert.deepEqual(drilldown.items.map(i=>i.id),[visible.id]);
  assert.deepEqual(data.widgets[0]?.rows.map(i=>i.key),[visible.key]);
  assert.deepEqual(data.projectIds,[f.main.id]);
});

test('a restricted project cannot be identified by creating or editing a public share',async t=>{
  const f=await issueFixture(t);
  const hidden=await f.project('PRIVATE');
  const rule={name:'Закрытые ссылки',blocks:['publicLinks'],projectIds:[hidden.id],exceptProjectIds:[],classifications:[]};
  await f.db.pool.query("UPDATE policy_settings SET anonymous=true,data_rules=$1",[JSON.stringify([rule])]);
  for (const [path,extra,revision] of [['/dashboards',{},{version:1}],['/query/filters',{q:''},{}]] as const) {
    const make=(id:string)=>f.request(f.member,path,'POST',{name:'Расписание',share:{kind:'public',id},...extra});
    const {id}=await response<{id:string}>(await make(f.main.id),201);
    const edit=(project:string)=>f.request(f.member,path+'/'+id,'PATCH',{share:{kind:'public',id:project},...revision});
    for (const operation of [make,edit]) {
      const hiddenResult=await operation(hidden.id);
      const absentResult=await operation(randomUUID());
      assert.equal(hiddenResult.status,404);
      assert.equal(absentResult.status,404);
      assert.deepEqual(await absentResult.json(),await hiddenResult.json());
    }
  }
});

test('contextual project references follow guest assignment and anonymous data rules throughout TQL',async t=>{
  const f=await issueFixture(t);
  const depot=await f.project('DEPOT');
  const yard=await f.project('YARD');
  const fields='/projects/'+f.main.id+'/custom-fields';
  const field=await response<CustomFieldDefinition>(await f.request(f.admin,fields,'POST',{
    name:'Терминал получателя',kind:'project',
  }),201);
  await response(await f.request(f.admin,fields+'/'+field.id+'/contexts','POST',{
    name:'Обработка в диспетчерской',defaultValue:depot.id,
  }),201);
  const create=(title:string,project:string)=>f.request(f.admin,f.list,'POST',{
    title,extensions:{customFields:{[field.id]:project}},
  }).then(res=>response<Issue>(res,201));
  const privateRef=await create('Приём документов на закрытом терминале',depot.id);
  const visibleRef=await create('Передать документы в диспетчерскую',f.main.id);
  await response(await f.request(f.admin,'/issues/'+privateRef.key,'PATCH',{
    extensions:{customFields:{[field.id]:yard.id}},
  }),200);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$3,'viewer'),($2,$3,'viewer')",[depot.id,yard.id,f.member.id]);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action IN ('project.view','issue.view')");
  const rule={name:'Закрытые терминалы',blocks:['anonymous'],projectIds:[depot.id,yard.id],exceptProjectIds:[],classifications:[]};
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true,data_rules=$1',[JSON.stringify([rule])]);
  const ref=`cf[${field.id}]` as const;
  const search=(q:string,read:(path:string)=>Promise<Response>)=>
    read('/query/search?'+new URLSearchParams({q,columns:ref})).then(res=>response<Page<QueryIssue>>(res,200));
  const member=(path:string)=>f.request(f.member,path);
  const matches=await search(ref+' = YARD',member);
  assert.deepEqual(matches.items.map(({id,values})=>[id,values?.[ref]]),[[privateRef.id,'Платформа доставки YARD']]);
  assert.deepEqual((await search(ref+' CHANGED',member)).items.length,2);
  await f.db.pool.query('INSERT INTO policy_guests VALUES($1,$2)',[f.member.id,f.main.id]);
  for (const read of [member,(path:string)=>fetch(f.base+path)]) {
    const issue=await response<Issue>(await read('/issues/'+privateRef.key),200);
    assert.equal((issue.extensions?.customFields as Record<string, unknown> | undefined)?.[field.id],undefined);
    assert.equal((await search(ref+' = YARD',read)).items.length,0);
    const empty=await search(ref+' IS EMPTY',read);
    assert.deepEqual(empty.items.map(({id,values})=>[id,values?.[ref]]),[[privateRef.id,null]]);
    const readable=await search(ref+' = SHIP',read);
    assert.deepEqual(readable.items.map(({id,values})=>[id,values?.[ref]]),[[visibleRef.id,'Платформа доставки SHIP']]);
    const options=await response<{options:{value:string}[]}>(await read('/query/suggestions?'+new URLSearchParams({field:ref})),200);
    assert.deepEqual(options.options.map(({value})=>value),[f.main.id]);
    assert.deepEqual((await search(ref+' CHANGED',read)).items.map(({id})=>id),[visibleRef.id]);
  }
});
