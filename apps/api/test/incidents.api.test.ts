import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {issueFixture,response} from './issues-fixture';

const signingSecret='secret-for-warehouse-alerts-1';
type Fixture=Awaited<ReturnType<typeof issueFixture>>;
type Provider='sentry'|'pagerduty'|'datadog'|'new-relic';
type Options={types:{id:string}[];statuses:{id:string;category:string}[]};

async function serviceAccount(f:Fixture) {
  const {rows:[account]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO users(name,email,service_account) VALUES('Мониторинг доставки',$1,true) RETURNING id`,
  [randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,account!.id]);
  return account!.id;
}

async function options(f:Fixture) {
  return response<Options>(await f.request(f.admin,f.options),200);
}

async function connect(f:Fixture,provider:Provider,resolvedStatusId?:string,actorId?:string,automatic=true) {
  const opts=await options(f);
  return response<{id:string;version:number}>(await f.request(f.admin,
    '/projects/'+f.main.id+'/incidents/connections','POST',{
      name:'Дежурная смена '+provider,provider,actorId:actorId??await serviceAccount(f),
      typeId:opts.types[0]!.id,signingSecret,resolvedStatusId,
      reopenedStatusId:resolvedStatusId?opts.statuses.find(status=>status.category==='todo')!.id:undefined,
      ...(provider==='sentry'&&automatic&&{sentryRule:{projects:[],levels:[],minOccurrences:1}}),
    }),201);
}

function delivery(f:Fixture,connectionId:string,provider:Provider,value:unknown,key=signingSecret,offset=0,requestId?:string,resource?:string) {
  const body=JSON.stringify(value);
  const stamp=String(Math.floor(Date.now()/1000)+offset);
  const signer=createHmac('sha256',key);
  const relay=provider==='datadog'||provider==='new-relic';
  if (relay) signer.update(stamp+'.');
  const digest=signer.update(body).digest('hex');
  const headers:Record<string,string>={'content-type':'application/json'};
  if (requestId) headers['request-id']=requestId;
  if (provider==='sentry') {
    headers['sentry-hook-signature']=digest;
    headers['sentry-hook-timestamp']=stamp;
    if (resource) headers['sentry-hook-resource']=resource;
  }
  else if (provider==='pagerduty') headers['x-pagerduty-signature']='v1='+digest;
  else {
    headers['x-taskcup-incident-timestamp']=stamp;
    headers['x-taskcup-incident-signature']='sha256='+digest;
  }
  return fetch(f.base+'/incidents/hooks/'+connectionId,{method:'POST',headers,body});
}

async function settled(f:Fixture,connectionId:string,count:number) {
  const deadline=Date.now()+10_000;
  for (;;) {
    const {rows}=await f.db.pool.query<{outcome:string}>(
      'SELECT outcome FROM incident_receipts WHERE connection_id=$1 AND processed_at IS NOT NULL ORDER BY number',[connectionId]);
    if (rows.length>=count || Date.now()>=deadline) {
      assert.equal(rows.length,count,JSON.stringify(rows));
      return rows.map(({outcome})=>outcome);
    }
    await delay(50);
  }
}

async function holdOutbox(f:Fixture,work:()=>Promise<void>) {
  const horizon=await f.db.pool.connect();
  try {
    await horizon.query('BEGIN');
    await horizon.query('SELECT pg_current_xact_id()');
    await work();
  } finally {
    await horizon.query('ROLLBACK');
    horizon.release();
  }
}

async function issue(f:Fixture,connection:string) {
  const {rows}=await f.db.pool.query<{id:string;title:string;status_id:string;state:string}>(
    `SELECT i.id,i.title,i.status_id,r.state FROM incident_records r JOIN issues i ON i.id=r.issue_id WHERE r.connection_id=$1`,[connection]);
  assert.equal(rows.length,1);
  return rows[0]!;
}

test('incident connections enforce project permissions and optimistic updates, and redact credentials',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/incidents/connections';
  const types=await options(f);
  const input={name:'Инциденты склада',provider:'pagerduty',actorId:await serviceAccount(f),typeId:types.types[0]!.id,signingSecret};
  await response(await f.request(f.viewer,path,'POST',input),403);
  const hidden=await response(await f.request(f.outsider,path,'POST',input),404);
  const absent=await response(await f.request(f.outsider,'/projects/'+randomUUID()+'/incidents/connections','POST',input),404);
  assert.deepEqual(hidden,absent);
  await response(await f.request(f.admin,path,'POST',{...input,actorId:'мусор'}),400);
  await response(await f.request(f.admin,path,'POST',{...input,actorId:randomUUID()}),404);
  const created=await response<{id:string;name:string;version:number;signingConfigured:boolean}>(
    await f.request(f.admin,path,'POST',input),201);
  assert.equal(created.name,input.name);
  assert.equal(created.signingConfigured,true);
  assert.equal(created.version,1);
  assert.ok(!JSON.stringify(created).includes(signingSecret));
  const page=await response<{items:{id:string}[]}>(await f.request(f.admin,path),200);
  assert.deepEqual(page.items.map(item=>item.id),[created.id]);
  assert.ok(!JSON.stringify(page).includes(signingSecret));
  await response(await f.request(f.admin,path+'/мусор','PATCH',{version:1,enabled:false}),400);
  const token=async (scope:'read'|'project:admin')=>{
    const {id,secret}=await response<{id:string;secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
      name:'Мониторинг склада '+scope,scopes:[scope],
    }),201);
    return {id,headers:{authorization:'Bearer '+secret,'content-type':'application/json'}};
  };
  const patch=(credential:Awaited<ReturnType<typeof token>>,body:unknown)=>fetch(f.base+path+'/'+created.id,{
    method:'PATCH',headers:credential.headers,body:JSON.stringify(body),
  });
  const disable={version:1,enabled:false};
  await response(await patch(await token('read'),disable),403);
  const manageToken=await token('project:admin');
  const changed=await response<{version:number;enabled:boolean}>(
    await patch(manageToken,disable),200);
  assert.equal(changed.version,2);
  assert.equal(changed.enabled,false);
  await response(await f.request(f.admin,path+'/'+created.id,'PATCH',{version:1,name:'Устаревшее имя'}),409);
  const blocker=await f.db.pool.connect();
  let pending:Promise<Response>|undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM incident_connections WHERE id=$1 FOR UPDATE',[created.id]);
    pending=patch(manageToken,{version:2,name:'Правка отозванным токеном'});
    const deadline=Date.now()+2000;
    for (;;) {
      const waiting=await f.db.pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query LIKE '%FROM incident_connections c WHERE c.id=%FOR UPDATE OF c'`);
      if (waiting.rowCount) break;
      assert.ok(Date.now()<deadline,'the edit reached the connection lock');
      await delay(25);
    }
    await response(await f.request(f.admin,'/profile/tokens/'+manageToken.id,'DELETE'),204);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  await response(await pending!,401);
  await response(await f.request(f.admin,path+'/'+created.id+'?version=2','DELETE'),204);
  const audit=await f.db.pool.query(`SELECT method,via,object_name FROM audit_entries
    WHERE action='incidents.manage' AND object_id=$1 ORDER BY at,id`,[created.id]);
  assert.deepEqual(audit.rows.map(({method,via})=>({method,via})),[
    {method:'POST',via:'session'},{method:'PATCH',via:'token'},{method:'DELETE',via:'session'},
  ]);
  assert.ok(!JSON.stringify(audit.rows).includes(signingSecret));
});

test('Sentry https://getsentry-sentry.mintlify.app/integrations/sentry-apps signs issue creation, resolution and reopening',async t=>{
  const f=await issueFixture(t);
  const done=(await options(f)).statuses.find(status=>status.category==='done')!.id;
  const connection=await connect(f,'sentry',done);
  const event={action:'created',installation:{uuid:randomUUID()},data:{issue:{
    id:'123',title:"TypeError: Cannot read property 'foo' of undefined",status:'unresolved',
    project:{id:'1',slug:'my-project'},permalink:'https://sentry.example.test/issues/123/?token=private',
  }},actor:{type:'user',id:'456',name:'Example Operator'}};
  const unauthorized=await response(await delivery(f,connection.id,'sentry',event,'invalid signing key'),401);
  assert.deepEqual(await response(await delivery(f,randomUUID(),'sentry',event),401),unauthorized);
  await response(await delivery(f,'not-a-uuid','sentry',event),400);
  await response(await delivery(f,connection.id,'sentry',{...event,data:{issue:{id:false,title:''}}}),400);
  const receipts=await Promise.all([delivery(f,connection.id,'sentry',event),delivery(f,connection.id,'sentry',event)]);
  for (const receipt of receipts) await response(receipt,202);
  assert.deepEqual(await settled(f,connection.id,1),['applied']);
  const created=await issue(f,connection.id);
  assert.equal(created.title,event.data.issue.title);
  const page=await response<{items:{object:{url:string}}[]}>(await f.request(f.viewer,'/issues/SHIP-1/remote-links'),200);
  assert.deepEqual(page.items.map(link=>link.object.url),['https://sentry.example.test/issues/123/']);
  await response(await f.request(f.outsider,'/issues/SHIP-1/remote-links'),404);
  await response(await delivery(f,connection.id,'sentry',{...event,action:'resolved'}),202);
  assert.deepEqual(await settled(f,connection.id,2),['applied','applied']);
  const resolved=await issue(f,connection.id);
  assert.equal(resolved.id,created.id);
  assert.equal(resolved.status_id,done);
  await response(await delivery(f,connection.id,'sentry',{...event,action:'unresolved'}),202);
  await settled(f,connection.id,3);
  assert.equal((await issue(f,connection.id)).status_id,created.status_id);
  await response(await delivery(f,connection.id,'sentry',{...event,action:'resolved'}),202);
  assert.equal((await f.db.pool.query('SELECT FROM incident_receipts WHERE connection_id=$1',[connection.id])).rowCount,3);
});

test('Sentry rejects stale webhook timestamps, drops redelivered bodies and applies new deliveries',async t=>{
  const f=await issueFixture(t);
  const done=(await options(f)).statuses.find(status=>status.category==='done')!.id;
  const connection=await connect(f,'sentry',done,undefined,false);
  const event={installation:{uuid:'00000000-0000-4000-8000-000000000001'},actor:{type:'user',id:'456',name:'Example Operator'}};
  const issueData={id:'1234567890',title:'Ошибка маркировки партии',project:{id:'112313123123134',slug:'python'},
    permalink:'https://sentry.example.test/issues/1234567890/'};
  const send=(action:'created'|'resolved'|'unresolved',requestId=randomUUID(),offset=0,count='3')=>delivery(f,connection.id,'sentry',{
    ...event,action,data:{issue:{...issueData,count,status:action==='resolved'?'resolved':'unresolved'}},
  },signingSecret,offset,requestId);
  await response(await send('created',randomUUID(),-601),401);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/incidents/connections/'+connection.id,'PATCH',{
    version:1,sentryRule:{projects:[],levels:[],minOccurrences:1},
  }),200);
  await response(await send('created'),202);
  await settled(f,connection.id,1);
  await response(await send('resolved'),202);
  await settled(f,connection.id,2);
  const firstReopen=randomUUID();
  await response(await send('unresolved',firstReopen),202);
  await settled(f,connection.id,3);
  assert.equal((await issue(f,connection.id)).state,'open');
  const receipts=async()=>(await f.db.pool.query('SELECT FROM incident_receipts WHERE connection_id=$1',[connection.id])).rowCount;
  await response(await send('unresolved',randomUUID()),202);
  assert.equal(await receipts(),3);
  await response(await send('resolved',randomUUID()),202);
  await settled(f,connection.id,4);
  assert.equal((await issue(f,connection.id)).status_id,done);
  await response(await send('resolved',randomUUID()),202);
  assert.equal(await receipts(),4);
  await response(await send('unresolved',firstReopen),202);
  assert.equal(await receipts(),4);
  const secondReopen=randomUUID();
  await response(await send('unresolved',secondReopen),202);
  await response(await send('unresolved',secondReopen),202);
  assert.deepEqual(await settled(f,connection.id,5),['applied','applied','applied','applied','applied']);
  assert.equal((await issue(f,connection.id)).state,'open');
});

test('Sentry creation stays off until an issue rule matches project, level and occurrence count',async t=>{
  const f=await issueFixture(t);
  const connection=await connect(f,'sentry',undefined,undefined,false);
  const send=(id:string,project:string,level:string,count:string)=>delivery(f,connection.id,'sentry',{action:'created',
    data:{issue:{id,title:'Сбой обновления остатков на складе',project:{id:'112313123123134',slug:project},level,count}},
  });
  await response(await send('777','warehouse','error','300'),202);
  assert.deepEqual(await settled(f,connection.id,1),['ignored']);
  const path='/projects/'+f.main.id+'/incidents/connections/'+connection.id;
  await response(await f.request(f.admin,path,'PATCH',{version:1,
    sentryRule:{projects:['warehouse'],levels:['error','fatal'],minOccurrences:10}}),200);
  await response(await send('778','other','error','100'),202);
  await response(await send('779','warehouse','info','100'),202);
  await response(await send('780','warehouse','error','9'),202);
  await response(await send('781','warehouse','fatal','10'),202);
  assert.deepEqual(await settled(f,connection.id,5),['ignored','ignored','ignored','ignored','applied']);
  assert.equal((await issue(f,connection.id)).title,'Сбой обновления остатков на складе');
});

test('Sentry https://docs.sentry.io/integrations/integration-platform/webhooks/issue-alerts/ counts two distinct signed triggers',async t=>{
  const f=await issueFixture(t);
  const connection=await connect(f,'sentry',undefined,undefined,false);
  const path='/projects/'+f.main.id+'/incidents/connections/'+connection.id;
  await response(await f.request(f.admin,path,'PATCH',{version:1,
    sentryRule:{projects:['112313'],levels:['error'],minOccurrences:2}}),200);
  const eventId='0'.repeat(31)+'1';
  const data={issue_id:'9999999991',title:'Ошибка выдачи накладной: ReferenceError',project:112313,level:'error',
    web_url:'https://sentry.example.test/organizations/fixture/issues/9999999991/events/'+eventId+'/',
    datetime:'2025-11-10T20:56:00.679000+00:00',event_id:eventId};
  const send=(event:typeof data,rule:string)=>delivery(f,connection.id,'sentry',{action:'triggered',
    data:{event,triggered_rule:rule},installation:{uuid:'00000000-0000-4000-8000-000000000001'},
  },signingSecret,0,randomUUID(),'event_alert');
  await response(await send(data,'Сбой выдачи накладной'),202);
  assert.deepEqual(await settled(f,connection.id,1),['ignored']);
  await response(await send(data,'Вторая настройка того же события'),202);
  assert.equal((await f.db.pool.query('SELECT FROM incident_receipts WHERE connection_id=$1',[connection.id])).rowCount,1);
  await response(await send({...data,datetime:'2025-11-10T20:56:09.679000+00:00',
    event_id:'0'.repeat(31)+'2'},'Сбой выдачи накладной'),202);
  assert.deepEqual(await settled(f,connection.id,2),['ignored','applied']);
  assert.equal((await issue(f,connection.id)).title,data.title);
});

test('PagerDuty https://support.pagerduty.com/main/docs/webhooks matches the v3 incident ID and ignores late triggers',async t=>{
  const f=await issueFixture(t);
  const connection=await connect(f,'pagerduty');
  const event={id:'00000000000000000000000001',event_type:'incident.triggered',resource_type:'incident',
    occurred_at:'2026-11-24T02:53:36.042Z',data:{id:'TEST000000000',type:'incident',title:'Incident title',
      html_url:'https://pagerduty.example.test/incidents/TEST000000000'}};
  const late={...event,id:'00000000000000000000000002',occurred_at:'2026-11-23T02:53:36.042Z'};
  const resolution={...event,id:'00000000000000000000000003',event_type:'incident.resolved',occurred_at:'2026-11-25T02:53:36.042Z'};
  await response(await delivery(f,connection.id,'pagerduty',{event}),202);
  await settled(f,connection.id,1);
  await response(await delivery(f,connection.id,'pagerduty',{event:resolution}),202);
  await settled(f,connection.id,2);
  await response(await delivery(f,connection.id,'pagerduty',{event:late}),202);
  assert.deepEqual(await settled(f,connection.id,3),['applied','applied','ignored']);
  assert.equal((await issue(f,connection.id)).state,'resolved');
});

test('Datadog https://docs.datadoghq.com/integrations/webhooks/ uses monitor cycle identity and verifies timestamped relay signatures',async t=>{
  const f=await issueFixture(t);
  const connection=await connect(f,'datadog');
  const event={id:'1234567',alertCycleKey:'9bd4ac313a4d1e8fae2482df7b77628',alertTransition:'Triggered',
    alertTitle:'[Triggered on {host:ip-012345}] Host is Down',link:null,date:'1406662672000'};
  await response(await delivery(f,connection.id,'datadog',event,signingSecret,-600),401);
  await response(await delivery(f,connection.id,'datadog',{...event,date:{milliseconds:1406662672000}}),400);
  await response(await delivery(f,connection.id,'datadog',event),202);
  await settled(f,connection.id,1);
  assert.equal((await issue(f,connection.id)).title,event.alertTitle);
  await response(await delivery(f,connection.id,'datadog',{...event,id:'1234568',alertTransition:'Recovered',date:1406662673000}),202);
  await settled(f,connection.id,2);
  assert.equal((await issue(f,connection.id)).state,'resolved');
});

test('New Relic https://docs.newrelic.com/docs/alerts/get-notified/notification-integrations/ handles workflow templates and queued deliveries after account disable',async t=>{
  const f=await issueFixture(t);
  const actorId=await serviceAccount(f);
  const connection=await connect(f,'new-relic',undefined,actorId);
  const event={issueId:902557,issueTitle:'Недоступность сервиса отгрузки',state:'ACTIVATED',
    issueUrl:'https://one.newrelic.com/alerts-ai/issue/902557',updatedAt:1764230000000};
  await holdOutbox(f,async()=>{
    await response(await delivery(f,connection.id,'new-relic',event),202);
    await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[actorId]);
  });
  assert.deepEqual(await settled(f,connection.id,1),['rejected']);
  await f.db.pool.query('UPDATE users SET active=true WHERE id=$1',[actorId]);
  await holdOutbox(f,async()=>{
    await response(await delivery(f,connection.id,'new-relic',{...event,updatedAt:1764230001000}),202);
    await response(await f.request(f.admin,'/projects/'+f.main.id+'/incidents/connections/'+connection.id,'PATCH',{
      name:'Дежурная смена платформы',version:connection.version,
    }),200);
  });
  assert.deepEqual(await settled(f,connection.id,2),['rejected','applied']);
  assert.equal((await issue(f,connection.id)).title,event.issueTitle);
});

test('external incident links canonicalize Zoom and CRM URLs without storing passcodes or exposing hidden issues',async t=>{
  const f=await issueFixture(t);
  const opts=await options(f);
  await response(await f.request(f.admin,f.list,'POST',{typeId:opts.types[0]!.id,title:'Связь со службой поддержки'}),201);
  const url='/issues/SHIP-1/incidents/external-links';
  const links=[
    ['https://us02web.zoom.us/j/00000000001?pwd=meeting-secret','https://us02web.zoom.us/j/00000000001','Zoom'],
    ['https://fixture.invalid.lightning.force.com/lightning/r/Case/500000000000001ZZZ/view?token=private','https://fixture.invalid.lightning.force.com/lightning/r/Case/500000000000001ZZZ/view','Salesforce'],
    ['https://developer.zendesk.com/agent/tickets/99999999999999999999#reply','https://developer.zendesk.com/agent/tickets/99999999999999999999','Zendesk'],
    ['https://app.hubspot.com/contacts/99999999999999999998/record/0-5/99999999999999999997','https://app.hubspot.com/contacts/99999999999999999998/record/0-5/99999999999999999997','HubSpot'],
    ['https://taskcup-fixture.service-now.com/incident.do?sys_id=00000000000000000000000000000000&sysparm_stack=private',
      'https://taskcup-fixture.service-now.com/incident.do?sys_id=00000000000000000000000000000000','ServiceNow'],
  ] as const;
  const [first]=links;
  await response(await f.request(f.viewer,url,'POST',{url:first[0]}),403);
  const hidden=await response(await f.request(f.outsider,url,'POST',{url:first[0]}),404);
  assert.deepEqual(await response(await f.request(f.outsider,'/issues/SHIP-999/incidents/external-links','POST',{url:first[0]}),404),hidden);
  for (const invalid of ['javascript:alert(1)','https://zoom.us.example.test/j/00000000001','https://zoom.us/s/00000000001','https://user@zoom.us/j/00000000001'])
    await response(await f.request(f.member,url,'POST',{url:invalid}),400);
  for (const [input,canonical,name] of links) {
    const linked=await response<{id:string;object:{url:string};application:{name:string}}>(
      await f.request(f.member,url,'POST',{url:input}),201);
    assert.equal(linked.object.url,canonical);
    assert.equal(linked.application.name,name);
    const duplicate=await response<{id:string}>(await f.request(f.member,url,'POST',{url:canonical}),200);
    assert.equal(duplicate.id,linked.id);
  }
});
