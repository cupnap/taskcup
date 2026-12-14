import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../src/bootstrap';
import {routeZoomToFixture} from './fixtures/zoom-fixture';
import {createTestServer} from './harness';
import {issueFixture,response} from './issues-fixture';

const fixture=process.env.INCIDENT_FIXTURE_URL;
const sentrySigningSecret='sentry-webhook-test-signing-secret';

test('upgrading a database with the existing bulk journal indexes preserves the valid indexes',async t=>{
  const instance=await createTestServer(createApp,undefined,'4085',async pool=>{
    await pool.query(`
      CREATE INDEX IF NOT EXISTS bulk_task_outbox_idx ON outbox_events ((payload->>'taskId')) WHERE type='bulk.completed';
      CREATE INDEX IF NOT EXISTS bulk_task_dead_letter_idx ON outbox_dead_letters ((payload->>'taskId')) WHERE type='bulk.completed';
      INSERT INTO taskcup_migrations(name)
      VALUES ('2102_bulk_task_outbox_concurrent.sql'),('2103_bulk_task_dead_letter_concurrent.sql')
      ON CONFLICT DO NOTHING`);
  });
  t.after(instance.close);
  const {rows}=await instance.db.pool.query<{name:string;indisvalid:boolean}>(`
    SELECT indexrelid::regclass::text AS name,indisvalid FROM pg_index
    WHERE indexrelid IN ('bulk_task_outbox_idx'::regclass,'bulk_task_dead_letter_idx'::regclass)
    ORDER BY name`);
  assert.deepEqual(rows,[{name:'bulk_task_dead_letter_idx',indisvalid:true},{name:'bulk_task_outbox_idx',indisvalid:true}]);
});

async function eventually<T>(read:()=>Promise<T>,matches:(value:T)=>boolean) {
  const stop=Date.now()+12_000;
  for (;;) {
    const value=await read();
    if (matches(value)) return value;
    assert.ok(Date.now()<stop,'expected background operation to complete');
    await delay(75);
  }
}

function useFixture(t:TestContext) {
  assert.match(fixture??'',/^https:\/\/incidents-fixture:9444$/);
  const previous=process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST='incidents-fixture';
  t.after(()=>{
    if (previous===undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST=previous;
  });
  return fixture!;
}

test('Sentry https://docs.sentry.io/api/events/update-an-issue/ retries Taskcup resolution and accepts a signed reopen',async t=>{
  const external=useFixture(t);
  const f=await issueFixture(t);
  const options=await response<{types:{id:string}[];statuses:{id:string;category:string}[]}>(await f.request(f.admin,f.options),200);
  const opened=options.statuses.find(item=>item.category==='todo')!.id;
  const resolved=options.statuses.find(item=>item.category==='done')!.id;
  const {rows:[actor]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO users(name,email,service_account) VALUES('Сервисная запись Sentry',$1,true) RETURNING id`,
  [randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,actor!.id]);
  const organization=randomUUID();
  const apiToken='test-sentry-token-'+organization;
  const path='/projects/'+f.main.id+'/incidents/connections';
  const input={name:'Ошибки доставки',provider:'sentry',actorId:actor!.id,typeId:options.types[0]!.id,
    signingSecret:sentrySigningSecret,resolvedStatusId:resolved,reopenedStatusId:opened,
    sentryRule:{projects:['delivery'],levels:[],minOccurrences:1},
    sentrySync:{baseUrl:external,organization,apiToken}};
  await response(await f.request(f.viewer,path,'POST',input),403);
  const connection=await response<{id:string;sentrySync:{organization:string;credentialConfigured:boolean}}>(
    await f.request(f.admin,path,'POST',input),201);
  assert.equal(connection.sentrySync.organization,organization);
  assert.equal(connection.sentrySync.credentialConfigured,true);
  assert.ok(!JSON.stringify(connection).includes(apiToken));
  const hook=async (action:'created'|'unresolved',key=sentrySigningSecret)=>{
    const body=JSON.stringify({action,installation:{uuid:'77cebea3-019e-484d-8673-6c3969698827'},data:{issue:{
      id:'123',title:"TypeError: Cannot read property 'foo' of undefined",status:'unresolved',
      project:{id:'1',slug:'delivery'},permalink:'https://sentry.example.test/issues/123/',
    }},actor:{type:'user',id:'456',name:'Example Operator'}});
    return fetch(f.base+'/incidents/hooks/'+connection.id,{method:'POST',body,headers:{
      'content-type':'application/json','sentry-hook-signature':createHmac('sha256',key).update(body).digest('hex'),
      'sentry-hook-timestamp':String(Math.floor(Date.now()/1000)),
    }});
  };
  await response(await hook('created'),202);
  const readIssue=async ()=> (await f.db.pool.query<{id:string;status_id:string}>(`
    SELECT i.id,i.status_id FROM incident_records r JOIN issues i ON i.id=r.issue_id WHERE r.connection_id=$1`,
  [connection.id])).rows[0];
  const initial=await eventually(readIssue,value=>value?.status_id===opened);
  await response(await f.request(f.admin,'/issues/SHIP-1','PATCH',{statusId:resolved}),200);
  const readProvider=async ()=>response<{status:string;requests:{id:string;status:string}[]}|null>(
    await fetch(external+'/fixture/sentry/'+organization),200);
  const updated=await eventually(readProvider,value=>value?.status==='resolved');
  assert.deepEqual(updated?.requests,[{id:'123',status:'resolved'},{id:'123',status:'resolved'}]);
  await response(await hook('unresolved','wrong-signature'),401);
  await response(await hook('unresolved'),202);
  await response(await hook('unresolved'),202);
  assert.equal((await eventually(readIssue,value=>value?.status_id===opened))?.id,initial?.id);
  const repeats=await f.db.pool.query('SELECT FROM incident_receipts WHERE connection_id=$1',[connection.id]);
  assert.equal(repeats.rowCount,2);

  await response(await f.request(f.admin,'/issues/SHIP-1','PATCH',{statusId:resolved}),200);
  await eventually(readProvider,value=>value?.requests.length===3);
  const {rows:[held]}=await f.db.pool.query<{id:string}>(`
    SELECT id FROM ecosystem_jobs WHERE project_id=$1 AND kind='incidents.sentry-status'
      AND lease_until>clock_timestamp()`,[f.main.id]);
  assert.ok(held);
  try {
    await response(await f.request(f.admin,path+'/'+connection.id,'PATCH',{version:1,enabled:false}),200);
  } finally {
    assert.equal((await response<{released:boolean}>(await fetch(external+'/fixture/release-sentry/'+organization,{method:'POST'}),200)).released,true);
  }
  const completed=await eventually(async ()=>(await f.db.pool.query<{outcome:string;attempts:number}>(`
    SELECT outcome,attempts FROM ecosystem_jobs WHERE id=$1`,[held.id])).rows[0],value=>!!value?.outcome);
  assert.equal(completed?.attempts,2);
  assert.equal((await readProvider())?.requests.length,3);
});

test('Sentry 401 requires reconnect, emits one event and notifies the authorized project administrator',async t=>{
  const external=useFixture(t);
  const f=await issueFixture(t);
  const options=await response<{types:{id:string}[];statuses:{id:string;category:string}[]}>(await f.request(f.admin,f.options),200);
  const opened=options.statuses.find(item=>item.category==='todo')!.id;
  const resolved=options.statuses.find(item=>item.category==='done')!.id;
  const {rows:[actor]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO users(name,email,service_account) VALUES('Сервисная запись Sentry',$1,true) RETURNING id`,
  [randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,actor!.id]);
  const organization=randomUUID();
  const path='/projects/'+f.main.id+'/incidents/connections';
  const input={name:'Отозванный токен',provider:'sentry',actorId:actor!.id,typeId:options.types[0]!.id,
    signingSecret:sentrySigningSecret,resolvedStatusId:resolved,reopenedStatusId:opened,
    sentrySync:{baseUrl:external,organization,apiToken:'revoked-sentry-token-'+organization}};
  const connection=await response<{id:string}>(await f.request(f.admin,path,'POST',input),201);
  const work=await response<{id:string}>(await f.request(f.member,f.list,'POST',{
    typeId:options.types[0]!.id,title:'Проверить авторизацию мониторинга',
  }),201);
  await f.db.pool.query(`INSERT INTO incident_records(connection_id,external_id,issue_id,state,occurred_at,receipt_number,linked)
    VALUES($1,'987',$2,'open',statement_timestamp(),1,true)`,[connection.id,work.id]);
  await response(await f.request(f.admin,'/issues/SHIP-1','PATCH',{statusId:resolved}),200);
  const readList=()=>f.request(f.admin,path).then(result=>response<{
    items:{sentrySync:{reconnectRequired:boolean}}[];
  }>(result,200));
  const list=await eventually(readList,value=>value.items[0]?.sentrySync.reconnectRequired===true);
  assert.ok(!JSON.stringify(list).includes(input.sentrySync.apiToken));
  const notices=await f.db.pool.query('SELECT user_id FROM notifications WHERE system_notice=$1',
    ['incidents.sentry.authorization-required']);
  assert.deepEqual(notices.rows.map(row=>row.user_id),[f.admin.id]);
  const saved=await response<{sentrySync:{reconnectRequired:boolean}}>(
    await f.request(f.admin,path+'/'+connection.id,'PATCH',{version:1,
      sentrySync:{baseUrl:external,organization,apiToken:'test-sentry-token-'+organization}}),200);
  assert.equal(saved.sentrySync.reconnectRequired,false);
});

test('Sentry links an existing issue, maps assigned users and synchronizes signed comment lifecycle',async t=>{
  const external=useFixture(t);
  const f=await issueFixture(t);
  const options=await response<{types:{id:string}[];statuses:{id:string;category:string}[]}>(await f.request(f.admin,f.options),200);
  const {rows:[account]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO users(name,email,service_account) VALUES('Аккаунт синхронизации склада',$1,true) RETURNING id`,
  [randomUUID()+'@example.test']);
  const {rows:people}=await f.db.pool.query<{id:string;email:string}>('SELECT id,email FROM users WHERE id=ANY($1)',[[f.member.id,f.admin.id]]);
  const email=(id:string)=>people.find(user=>user.id===id)!.email;
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,account!.id]);
  const organization=randomUUID();
  const connection=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/incidents/connections','POST',{
    name:'Разбор ошибок погрузки',provider:'sentry',actorId:account!.id,typeId:options.types[0]!.id,
    signingSecret:sentrySigningSecret,resolvedStatusId:options.statuses.find(item=>item.category==='done')!.id,
    reopenedStatusId:options.statuses.find(item=>item.category==='todo')!.id,
    sentrySync:{baseUrl:external,organization,apiToken:'test-sentry-token-'+organization},
  }),201);
  await response(await f.request(f.member,f.list,'POST',{typeId:options.types[0]!.id,title:'Ошибочный манифест рейса'}),201);
  const issue='/issues/SHIP-1';
  const externalId='94687';
  const binding={connectionId:connection.id,externalId};
  await response(await f.request(f.viewer,issue+'/incidents/sentry','POST',binding),403);
  await response(await f.request(f.member,issue+'/incidents/sentry','POST',{...binding,externalId:'не число'}),400);
  await response(await f.request(f.member,issue+'/incidents/sentry','POST',binding),204);
  await response(await f.request(f.member,issue+'/incidents/sentry','POST',binding),204);
  const hook=(resource:string,event:object)=>{
    const body=JSON.stringify(event);
    return fetch(f.base+'/incidents/hooks/'+connection.id,{method:'POST',body,headers:{
      'content-type':'application/json','sentry-hook-signature':createHmac('sha256',sentrySigningSecret).update(body).digest('hex'),
      'sentry-hook-timestamp':String(Math.floor(Date.now()/1000)),'sentry-hook-resource':resource,
    }});
  };
  await response(await hook('issue',{action:'assigned',data:{issue:{
    id:externalId,title:'Ошибочный манифест рейса',assignedTo:{type:'user',id:'1',email:email(f.member.id)},
  }}}),202);
  const current=()=>f.request(f.member,issue).then(result=>response<{assigneeId:string|null}>(result,200));
  assert.equal((await eventually(current,value=>value.assigneeId===f.member.id)).assigneeId,f.member.id);
  const stamp=Date.now();
  const inbound=(action:string,comment:string,offset:number)=>hook('comment',{action,data:{
    issue_id:Number(externalId),comment_id:1234,project_slug:'warehouse',comment,timestamp:new Date(stamp+offset).toISOString(),
  },installation:{uuid:'eac5a0ae-60ec-418f-9318-46dc5e7e52ec'},actor:{type:'user',id:1,name:'colleen'}});
  const comments=()=>f.request(f.viewer,issue+'/comments').then(result=>response<{items:{body:string}[]}>(result,200));
  await response(await inbound('created','Проверьте журнал рейса',0),202);
  await eventually(comments,value=>value.items[0]?.body==='Проверьте журнал рейса');
  await response(await inbound('updated','Записи относятся к другому рейсу',100),202);
  await eventually(comments,value=>value.items[0]?.body==='Записи относятся к другому рейсу');
  await response(await inbound('deleted','',200),202);
  await eventually(comments,value=>value.items.length===0);
  const local=await response<{id:string;version:number}>(await f.request(f.member,issue+'/comments','POST',{
    body:'Ответ Sentry потерян после записи комментария о повторах',
  }),201);
  const provider=()=>fetch(external+'/fixture/sentry/'+organization).then(result=>response<{
    assignedTo:string|null;comments:{data:{text:string}}[];
  }|null>(result,200));
  await eventually(provider,value=>value?.comments[0]?.data.text.startsWith('Ответ Sentry потерян')===true);
  await response(await f.request(f.member,issue+'/comments/'+local.id,'PATCH',{version:local.version,body:'Повторы устранены'}),200);
  await eventually(provider,value=>value?.comments.length===1 && value.comments[0]?.data.text.startsWith('Повторы устранены')===true);
  await response(await f.request(f.member,issue+'/comments/'+local.id,'DELETE'),204);
  await eventually(provider,value=>value?.comments.length===0);
  await response(await f.request(f.admin,issue+'/comments','POST',{
    body:'Закрытая ставка для выезда',visibility:{type:'role',id:'admin'},
  }),201);
  await response(await f.request(f.member,issue+'/comments','POST',{body:'Подтверждена проверка выезда'}),201);
  const notes=await eventually(provider,value=>value?.comments.some(note=>note.data.text.startsWith('Подтверждена проверка'))===true);
  assert.deepEqual(notes?.comments.map(note=>note.data.text.split('\n')[0]),['Подтверждена проверка выезда']);
  await response(await f.request(f.admin,issue,'PATCH',{assigneeId:f.admin.id}),200);
  assert.equal((await eventually(provider,value=>value?.assignedTo===email(f.admin.id)))!.assignedTo,email(f.admin.id));
});

test('Zoom https://developers.zoom.us/docs/api/meetings/ schedules once after OAuth retry and cancels from the issue',async t=>{
  const external=useFixture(t);
  const f=await issueFixture(t,async()=>routeZoomToFixture(await createApp(),external));
  const options=await response<{types:{id:string}[]}>(await f.request(f.admin,f.options),200);
  await response(await f.request(f.admin,f.list,'POST',{typeId:options.types[0]!.id,title:'Обсудить задержки доставки'}),201);
  const configPath='/projects/'+f.main.id+'/incidents/zoom';
  const accountId=randomUUID();
  const clientSecret='test-zoom-secret-'+accountId;
  const configuration={version:0,enabled:true,accountId,clientId:'client-'+accountId,clientSecret,host:'host@example.test'};
  await response(await f.request(f.viewer,configPath,'PUT',configuration),403);
  const config=await response<{credentialConfigured:boolean;version:number}>(await f.request(f.admin,configPath,'PUT',configuration),200);
  assert.equal(config.credentialConfigured,true);
  assert.ok(!JSON.stringify(config).includes(clientSecret));
  await response(await f.request(f.admin,configPath,'PUT',configuration),409);
  const path='/issues/SHIP-1/incidents/zoom';
  const startsAt=new Date(Date.now()+86400_000).toISOString().replace(/\.\d+Z$/,'.123Z');
  const confirmedStartsAt=startsAt.replace(/\.\d+Z$/,'.000Z');
  const input={requestId:randomUUID(),topic:'Разбор задержек в Курьерской службе',startsAt,duration:45};
  const hidden=await response(await f.request(f.outsider,path,'GET'),404);
  assert.deepEqual(hidden,await response(await f.request(f.outsider,'/issues/SHIP-999/incidents/zoom'),404));
  await response(await f.request(f.viewer,path,'POST',input),403);
  await response(await f.request(f.member,path,'POST',{...input,startsAt:'завтра'}),400);
  const create=()=>f.request(f.member,path,'POST',input);
  const queued=await response<{id:string}>(await create(),202);
  assert.equal((await response<{id:string}>(await create(),202)).id,queued.id);
  type Meeting={id:string;version:number;state:string;startsAt:string;joinUrl:string|null};
  const meeting=async ()=>(await response<{meeting:Meeting|null}>(await f.request(f.viewer,path),200)).meeting;
  const active=await eventually(meeting,value=>value?.state==='scheduled');
  assert.equal(active!.startsAt,confirmedStartsAt);
  assert.equal((await response<Meeting>(await create(),202)).id,queued.id);
  assert.match(active!.joinUrl!,/^https:\/\/us02web\.zoom\.us\/j\/\d+$/);
  const provider=()=>fetch(external+'/fixture/zoom/'+accountId).then(res=>response<{
    tokenRequests:number;creates:{id:number;topic:string;start:string;duration:number}[];cancels:string[];
  }>(res,200));
  const before=await provider();
  assert.equal(before.tokenRequests,2);
  assert.deepEqual(before.creates,[{id:before.creates[0]!.id,topic:input.topic,start:startsAt,duration:45}]);
  const tql='/query/search?'+new URLSearchParams({q:'project = SHIP AND zoomMeeting IS NOT EMPTY ORDER BY zoomMeeting DESC'});
  const search=await response<{items:{key:string}[]}>(await f.request(f.viewer,tql),200);
  assert.deepEqual(search.items.map(item=>item.key),['SHIP-1']);
  await response(await f.request(f.member,path+'/мусор?version='+active!.version,'DELETE'),400);
  await response(await f.request(f.member,path+'/'+queued.id+'?version=1','DELETE'),409);
  await response(await f.request(f.member,path+'/'+queued.id+'?version='+active!.version,'DELETE'),202);
  assert.equal((await eventually(meeting,value=>value?.state==='cancelled'))!.joinUrl,null);
  assert.deepEqual((await provider()).cancels,[String(before.creates[0]!.id)]);
  assert.equal((await response<{items:{key:string}[]}>(await f.request(f.viewer,tql),200)).items.length,0);

  // The provider commits a second meeting and drops the HTTP response.
  const uncertain={...input,requestId:randomUUID(),topic:'Ответ потерян при создании встречи'};
  await response(await f.request(f.member,path,'POST',uncertain),202);
  const recovered=await eventually(meeting,value=>value?.state==='scheduled');
  assert.equal(recovered?.startsAt,confirmedStartsAt);
  assert.equal((await provider()).creates.length,2);
  await response(await f.request(f.member,path+'/'+recovered!.id+'?version='+recovered!.version,'DELETE'),202);
  await eventually(meeting,value=>value?.state==='cancelled');

  const inFlight={...input,requestId:randomUUID(),topic:'Ответ задержан после создания встречи'};
  const racing=await response<Meeting>(await f.request(f.member,path,'POST',inFlight),202);
  const created=await eventually(provider,value=>value.creates.length===3);
  try {
    await response(await f.request(f.member,path+'/'+racing.id+'?version='+racing.version,'DELETE'),202);
  } finally {
    assert.equal((await response<{released:boolean}>(await fetch(external+'/fixture/release-zoom/'+accountId,{method:'POST'}),200)).released,true);
  }
  assert.equal((await eventually(meeting,value=>value?.state==='cancelled'))?.id,racing.id);
  assert.equal((await provider()).cancels.at(-1),String(created.creates[2]!.id));
});

test('Zoom schedules multiple active meetings for one issue and exposes only one task in TQL',async t=>{
  const external=useFixture(t);
  const f=await issueFixture(t,async()=>routeZoomToFixture(await createApp(),external));
  const options=await response<{types:{id:string}[]}>(await f.request(f.admin,f.options),200);
  await response(await f.request(f.member,f.list,'POST',{typeId:options.types[0]!.id,title:'Разобрать план отгрузки'}),201);
  const accountId=randomUUID();
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/incidents/zoom','PUT',{
    version:0,enabled:true,accountId,clientId:'client-'+accountId,clientSecret:'test-zoom-secret-'+accountId,host:'host@example.test',
  }),200);
  const path='/issues/SHIP-1/incidents/zoom';
  const start=new Date(Date.now()+36*3600_000).toISOString();
  const first=await response<{id:string}>(await f.request(f.member,path,'POST',{
    requestId:randomUUID(),topic:'Звонок с курьером',startsAt:start,duration:20,
  }),202);
  const second=await response<{id:string}>(await f.request(f.member,path,'POST',{
    requestId:randomUUID(),topic:'Разбор с диспетчером',startsAt:new Date(Date.parse(start)+3600_000).toISOString(),duration:45,
  }),202);
  const details=await eventually(()=>f.request(f.member,path).then(result=>response<{
    meetings:{id:string;state:string}[];
  }>(result,200)),value=>value.meetings?.filter(meeting=>meeting.state==='scheduled').length===2);
  assert.deepEqual(new Set(details.meetings.map(meeting=>meeting.id)),new Set([first.id,second.id]));
  const tql='/query/search?'+new URLSearchParams({q:'project = SHIP AND zoomMeeting IS NOT EMPTY ORDER BY zoomMeeting'});
  const search=await response<{items:{key:string}[]}>(await f.request(f.member,tql),200);
  assert.deepEqual(search.items.map(item=>item.key),['SHIP-1']);
  const destination=await f.project('DEPOT');
  const target=await response<{types:{id:string;isDefault:boolean}[]}>(
    await f.request(f.admin,'/projects/'+destination.id+'/issue-options'),200);
  const moved=await response<{key:string}>(await f.request(f.admin,'/issues/SHIP-1/move','POST',{
    projectId:destination.id,typeId:target.types.find(item=>item.isDefault)!.id,
  }),200);
  await response(await f.request(f.admin,'/projects/'+destination.id+'/incidents/zoom','PUT',{
    version:0,enabled:true,accountId,clientId:'client-'+accountId,clientSecret:'test-zoom-secret-'+accountId,host:'host@example.test',
  }),200);
  const movedPath='/issues/'+moved.key+'/incidents/zoom';
  await response(await f.request(f.admin,movedPath,'POST',{
    requestId:randomUUID(),topic:'Звонок с командой нового склада',startsAt:start,duration:20,
  }),202);
  await eventually(()=>f.request(f.admin,movedPath).then(result=>response<{meeting:{state:string}|null}>(result,200)),
    value=>value.meeting?.state==='scheduled');
  const after='/query/search?'+new URLSearchParams({q:'project = DEPOT AND zoomMeeting IS NOT EMPTY'});
  const visible=await response<{items:{key:string}[]}>(await f.request(f.admin,after),200);
  assert.deepEqual(visible.items.map(row=>row.key),[moved.key]);
});

test('Zoom user consent and token refresh schedule as me, move a meeting and fetch a recording without passcodes',async t=>{
  const external=useFixture(t);
  const f=await issueFixture(t,async()=>routeZoomToFixture(await createApp(),external));
  const options=await response<{types:{id:string}[]}>(await f.request(f.admin,f.options),200);
  await response(await f.request(f.member,f.list,'POST',{typeId:options.types[0]!.id,title:'Сверить план рейсов'}),201);
  const client=randomUUID();
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/incidents/zoom','PUT',{
    version:0,enabled:true,authorizationMode:'user',accountId:null,host:null,clientId:'client-'+client,
    clientSecret:'test-zoom-secret-'+client,
  }),200);
  const path='/issues/SHIP-1/incidents/zoom';
  const start=new Date(Date.now()+24*3600_000).toISOString();
  const input={requestId:randomUUID(),topic:'Звонок с координатором',startsAt:start,duration:25};
  await response(await f.request(f.member,path,'POST',input),409);
  await response(await f.request(f.viewer,path+'/authorize','POST',{}),403);
  const kickoff=await response<{url:string}>(await f.request(f.member,path+'/authorize','POST',{}),201);
  const authorization=new URL(kickoff.url);
  assert.equal(authorization.origin,'https://zoom.us');
  const callback=f.base+'/incidents/zoom/oauth/callback?'+new URLSearchParams({
    state:authorization.searchParams.get('state')!,code:'test-zoom-code-'+client,
  });
  const complete=(cookie:string)=>fetch(callback,{headers:{cookie},redirect:'manual'});
  await response(await complete(f.admin.cookie),404);
  const redirected=await complete(f.member.cookie);
  assert.equal(redirected.status,303);
  assert.equal(redirected.headers.get('location'),'/browse/SHIP-1');
  await response(await complete(f.member.cookie),404);
  type Meeting={id:string;state:string;version:number;startsAt:string;recordingUrl:string|null};
  const details=()=>f.request(f.member,path).then(result=>response<{authorization:string;meeting:Meeting|null}>(result,200));
  await eventually(details,value=>value.authorization==='connected');
  await response(await f.request(f.member,path,'POST',input),202);
  const scheduled=(await eventually(details,value=>value.meeting?.state==='scheduled')).meeting!;
  const startsAt=new Date(Date.parse(start)+7200_000).toISOString();
  await response(await f.request(f.admin,path+'/'+scheduled.id,'PATCH',{version:scheduled.version,startsAt}),404);
  await response(await f.request(f.member,path+'/'+scheduled.id,'PATCH',{version:scheduled.version-1,startsAt}),409);
  await response(await f.request(f.member,path+'/'+scheduled.id,'PATCH',{version:scheduled.version,startsAt}),202);
  const moved=(await eventually(details,value=>value.meeting?.state==='scheduled'&&
    Date.parse(value.meeting.startsAt)===Math.floor(Date.parse(startsAt)/1000)*1000)).meeting!;
  const provider=await response<{tokenRequests:number;hosts:string[];moves:{start:string}[]}>(
    await fetch(external+'/fixture/zoom/'+client),200);
  assert.equal(provider.tokenRequests,2);
  assert.deepEqual(provider.hosts,['me']);
  assert.equal(provider.moves[0]?.start,startsAt);
  await f.db.pool.query(`UPDATE incident_zoom_meetings SET confirmed_at=statement_timestamp()-interval '3 hours' WHERE id=$1`,[moved.id]);
  const search='/query/search?'+new URLSearchParams({q:'project = SHIP AND zoomMeeting IS NOT EMPTY'});
  await eventually(()=>f.request(f.member,search).then(result=>response<{items:unknown[]}>(result,200)),
    value=>value.items.length===0);
  const expired=(await details()).meeting!;
  assert.equal(expired.state,'expired');
  await response(await f.request(f.member,path+'/'+moved.id+'/recording','POST',{version:expired.version}),202);
  assert.equal((await eventually(details,value=>!!value.meeting?.recordingUrl)).meeting?.recordingUrl,
    'https://us02web.zoom.us/rec/share/test_recording');
});

test('Sentry ignores a delayed resolve after reopening and applies a fresh delivery with the same signed body (https://docs.sentry.io/integrations/integration-platform/webhooks/)',async t=>{
  const f=await issueFixture(t);
  const options=await response<{types:{id:string}[];statuses:{id:string;category:string}[]}>(await f.request(f.admin,f.options),200);
  const opened=options.statuses.find(item=>item.category==='todo')!.id;
  const resolved=options.statuses.find(item=>item.category==='done')!.id;
  const {rows:[actor]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO users(name,email,service_account) VALUES('Sentry склада',$1,true) RETURNING id`,[randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,actor!.id]);
  const connection=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/incidents/connections','POST',{
    name:'Ошибки склада',provider:'sentry',actorId:actor!.id,typeId:options.types[0]!.id,signingSecret:sentrySigningSecret,
    resolvedStatusId:resolved,reopenedStatusId:opened,sentryRule:{projects:['delivery'],levels:[],minOccurrences:1}}),201);
  const body=(action:string,status:string)=>JSON.stringify({action,installation:{uuid:'77cebea3-019e-484d-8673-6c3969698827'},
    data:{issue:{id:'4242',title:'TypeError в расчёте веса',status,level:'error',count:'3',
      lastSeen:'2026-11-30T10:00:00.000000Z',project:{id:'1',slug:'delivery'},permalink:'https://sentry.example.test/issues/4242/'}},
    actor:{type:'user',id:'456',name:'Example Operator'}});
  const stamp=String(Math.floor(Date.now()/1000));
  const send=(raw:string,requestId=randomUUID().replaceAll('-',''))=>fetch(f.base+'/incidents/hooks/'+connection.id,{method:'POST',body:raw,headers:{
    'content-type':'application/json','sentry-hook-signature':createHmac('sha256',sentrySigningSecret).update(raw).digest('hex'),
    'sentry-hook-timestamp':stamp,'request-id':requestId,'sentry-hook-resource':'issue'}});
  const status=async()=>(await f.db.pool.query<{status_id:string}>(`
    SELECT i.status_id FROM incident_records r JOIN issues i ON i.id=r.issue_id WHERE r.connection_id=$1`,[connection.id])).rows[0]?.status_id;
  const receipts=async()=>(await f.db.pool.query('SELECT FROM incident_receipts WHERE connection_id=$1',[connection.id])).rowCount;
  await response(await send(body('created','unresolved')),202);
  await eventually(status,value=>value===opened);
  const resolveBody=body('resolved','resolved');
  const firstResolve=randomUUID().replaceAll('-','');
  await response(await send(resolveBody,firstResolve),202);
  assert.equal(await eventually(status,value=>value===resolved),resolved);
  await response(await send(resolveBody),202);
  assert.equal(await receipts(),2,'a redelivered resolve was admitted twice');
  await response(await send(body('unresolved','unresolved')),202);
  assert.equal(await eventually(status,value=>value===opened),opened);
  await response(await send(resolveBody,firstResolve),202);
  assert.equal(await receipts(),3,'a retry of the original resolve was admitted after reopening');
  assert.equal(await status(),opened);
  await response(await send(resolveBody),202);
  assert.equal(await eventually(status,value=>value===resolved),resolved,'Sentry resolved the issue again but Taskcup stays open');
  assert.equal(await receipts(),4);
});

test('Zoom meetings stay on the issue card and remain cancellable after the issue moves to another project',async t=>{
  const external=useFixture(t);
  const f=await issueFixture(t,async()=>routeZoomToFixture(await createApp(),external));
  const options=await response<{types:{id:string}[]}>(await f.request(f.admin,f.options),200);
  await response(await f.request(f.member,f.list,'POST',{typeId:options.types[0]!.id,title:'Созвон по задержке рейса'}),201);
  const accountId=randomUUID();
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/incidents/zoom','PUT',{
    version:0,enabled:true,accountId,clientId:'client-'+accountId,clientSecret:'test-zoom-secret-'+accountId,host:'host@example.test'}),200);
  const created=await response<{id:string}>(await f.request(f.member,'/issues/SHIP-1/incidents/zoom','POST',{
    requestId:randomUUID(),topic:'Разбор задержки',startsAt:new Date(Date.now()+36*3600_000).toISOString(),duration:30}),202);
  type Card={meetings:{id:string;state:string;version:number}[]};
  await eventually(()=>f.request(f.member,'/issues/SHIP-1/incidents/zoom').then(result=>response<Card>(result,200)),
    value=>value.meetings.some(meeting=>meeting.state==='scheduled'));
  const destination=await f.project('DEPOT');
  const target=await response<{types:{id:string;isDefault:boolean}[]}>(await f.request(f.admin,'/projects/'+destination.id+'/issue-options'),200);
  const moved=await response<{key:string}>(await f.request(f.admin,'/issues/SHIP-1/move','POST',{
    projectId:destination.id,typeId:target.types.find(item=>item.isDefault)!.id}),200);
  const card=await response<Card>(await f.request(f.admin,'/issues/'+moved.key+'/incidents/zoom'),200);
  const meeting=card.meetings.find(item=>item.id===created.id);
  assert.ok(meeting,'the meeting disappeared from the moved issue');
  const query=await response<{items:{key:string}[]}>(await f.request(f.admin,'/query/search?'+new URLSearchParams({
    q:'project = DEPOT AND zoomMeeting IS NOT EMPTY'})),200);
  assert.deepEqual(query.items.map(item=>item.key),[moved.key]);
  await response(await f.request(f.admin,'/issues/'+moved.key+'/incidents/zoom/'+created.id+'?version='+meeting.version,'DELETE'),202);
  await eventually(()=>f.request(f.admin,'/issues/'+moved.key+'/incidents/zoom').then(result=>response<Card>(result,200)),
    value=>value.meetings.find(item=>item.id===created.id)?.state==='cancelled');
});
