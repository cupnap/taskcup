import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {PoolClient} from 'pg';
import {documentToText,type IssueActivityItem,type IssueComment,type Page,type RichDocument,
  type WebhookDelivery,type WebhookDeliveryDetail} from '@taskcup/shared';
import {EcosystemJobs} from '../src/modules/ecosystem-jobs';
import {gate,issue as newPeerIssue,pair,wake} from './fixtures/peer-sync-sites';
import {subscribe,webhookPath,webhookReceiver} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';
import {issueToolClient} from './mcp-issues-client';

const origin='https://crm-fixture:9443';
function allowFixture(t:TestContext) {
  const previous=process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST=['crm-fixture','127.0.0.1',previous].filter(Boolean).join(',');
  t.after(()=>{
    if (previous===undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST=previous;
  });
}
const providers=[
  ['salesforce','500ZZ000000ab01YAA','Closed','https://developer.salesforce.com/docs/platform/object-reference/references/standard-objects/object-case.html'],
  ['zendesk','99991','solved','https://developer.zendesk.com/api-reference/ticketing/tickets/tickets/'],
  ['hubspot','999992','3','https://developers.hubspot.com/blog/a-developers-guide-to-hubspot-crm-objects-ticket-object'],
  ['servicenow','00000000000000000000000000000001','6','https://www.servicenow.com/docs/r/api-reference/rest-apis/c_TableAPI.html'],
] as const;
type State={statuses:string[];comments:string[];writes:number;tokens:number;recoveryCursors:number[]};
type Link={id:string;state:string;issueKey:string|null};

async function eventually<T>(probe:()=>Promise<T>,ready:(value:T)=>boolean) {
  const deadline=Date.now()+15_000;
  while (true) {
    const value=await probe();
    if (ready(value)) return value;
    assert.ok(Date.now()<deadline,JSON.stringify(value));
    await delay(75);
  }
}

for (const [provider,recordId,done,docs] of providers) {
  test(provider+' '+docs+' imports a record, projects Taskcup status and private comments, and reconciles an ambiguous reply',async t=>{
    allowFixture(t);
    const f=await issueFixture(t);
    const path='/projects/'+f.main.id+'/crm';
    const payload={id:recordId,provider,token:'fixture-bearer-'+randomUUID(),title:'Сбой регистрации накладной',
      description:provider==='salesforce'?null:'Отправка застряла на складе.\nНомер накладной 493811.',dropFirstComment:true,
      adjacentNotes:['Переадресовано на склад № 17.','Клиент попросил прислать копию накладной.']};
    const fixture=origin+'/fixture/'+recordId;
    await response(await fetch(fixture,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(payload)}),200);
    const options=await response<{types:{id:string}[];statuses:{id:string;category:string}[]}>(await f.request(f.admin,f.options),200);
    const {rows:[service]}=await f.db.pool.query<{id:string}>(`
      INSERT INTO users(name,email,service_account) VALUES('Интеграция службы поддержки',$1,true) RETURNING id`,
    [randomUUID()+'@example.test']);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,service!.id]);
    const credential=provider==='zendesk'
      ? {kind:'oauth',clientId:recordId,clientSecret:'oauth-client-secret-for-fixture'}
      : provider==='hubspot'
        ? {kind:'oauth',clientId:recordId,clientSecret:'oauth-client-secret-for-fixture',refreshToken:'refresh-token-for-fixture'}
        : {kind:'token',token:payload.token};
    const configuration={provider,baseUrl:origin,name:'Поддержка склада',actorId:service!.id,typeId:options.types[0]!.id,
      ...(provider==='hubspot'&&{portalId:'99999'}),statusMap:{done},exportComments:true,credential};
    const hidden=await response(await f.request(f.outsider,path+'/connections','POST',configuration),404);
    assert.deepEqual(hidden,await response(await f.request(f.outsider,'/projects/'+randomUUID()+'/crm/connections','POST',configuration),404));
    await response(await f.request(f.viewer,path+'/connections','POST',configuration),403);
    for (const baseUrl of ['мусор','http://crm-fixture:9443','https://user:pass@crm-fixture:9443','https://crm-fixture:9443?token=hide'])
      await response(await f.request(f.admin,path+'/connections','POST',{...configuration,baseUrl}),400);
    const connection=await response<{id:string;credentialConfigured:boolean;version:number}>(await f.request(f.admin,path+'/connections','POST',configuration),201);
    assert.equal(connection.credentialConfigured,true);
    assert.ok(!JSON.stringify(connection).includes(payload.token));
    assert.doesNotMatch(JSON.stringify(connection),/oauth-client-secret|refresh-token-for-fixture/);
    const target=path+'/connections/'+connection.id+'/imports';
    await response(await f.request(f.admin,target,'POST',{recordId:'../../секрет'}),400);
    await response(await f.request(f.admin,path+'/connections/мусор/imports','POST',{recordId}),400);
    await response(await f.request(f.admin,path+'/connections/'+randomUUID()+'/imports','POST',{recordId}),404);
    const requested=await response<Link>(await f.request(f.admin,target,'POST',{recordId}),202);
    const duplicateId=provider==='salesforce'?recordId.toUpperCase():recordId;
    const duplicate=await response<Link>(await f.request(f.admin,target,'POST',{recordId:duplicateId}),202);
    assert.equal(duplicate.id,requested.id);
    const imported=await eventually(async()=>response<Link>(await f.request(f.admin,path+'/imports/'+requested.id),200),row=>row.state==='linked');
    const issuePath='/issues/'+imported.issueKey;
    const issue=await response<{title:string;descriptionDocument:RichDocument}>(await f.request(f.admin,issuePath),200);
    assert.equal(issue.title,payload.title);
    assert.equal(documentToText(issue.descriptionDocument).replace(/\n+/g,'\n'),payload.description??'');
    const links=await response<{items:{application:{type:string}}[]}>(await f.request(f.viewer,issuePath+'/remote-links'),200);
    assert.deepEqual(links.items.map(link=>link.application.type),['taskcup.crm.'+provider]);
    await response(await f.request(f.member,issuePath,'PATCH',{statusId:options.statuses.find(status=>status.category==='done')!.id}),200);
    const getState=async()=>response<State>(await fetch(fixture),200);
    assert.deepEqual((await eventually(getState,row=>row.statuses.length>0)).statuses,[done]);
    const note='Склад восстановил отправку для заказа № 493811.';
    const body=provider==='salesforce'?Array(60).fill(note).join('\n'):note;
    const expectedNotes=provider==='salesforce'?2:1;
    const sentComment=await response<{id:string;version:number}>(await f.request(f.member,issuePath+'/comments','POST',{body}),201);
    await eventually(async()=>{
      const result=await f.db.pool.query<{outcome:string;attempts:number}>(`
        SELECT outcome,attempts FROM ecosystem_jobs WHERE kind='crm.comment' AND outcome IS NOT NULL`);
      return result.rows[0];
    },row=>row?.outcome==='done'&&row.attempts>=2);
    const observed=await getState();
    assert.equal(observed.comments.length,expectedNotes);
    if (provider!=='servicenow') assert.ok(observed.recoveryCursors.includes(2),'recovery did not reach the second provider page');
    if (provider==='salesforce')
      assert.equal(observed.comments.map(value=>value.split('\n\n[Taskcup delivery')[0]).join(''),body);
    else assert.match(observed.comments[0]!,/Склад восстановил отправку/);
    if (credential.kind==='oauth') assert.ok(observed.tokens>=1);
    const commentPath=issuePath+'/comments/'+sentComment.id;
    await response(await f.request(f.member,commentPath,'PATCH',{version:sentComment.version,body:'Отправку восстановили частично.'}),200);
    await eventually(getState,value=>value.comments.at(-1)?.includes('Отправку восстановили частично.')??false);
    await response(await f.request(f.member,commentPath,'DELETE',{}),204);
    const withCorrection=await eventually(getState,value=>value.comments.length===expectedNotes+2);
    assert.match(withCorrection.comments.at(-1)!,/deleted in Taskcup/);
    await response(await f.request(f.admin,issuePath+'/comments','POST',{
      body:'Внутреннее согласование ставки.',visibility:{type:'role',id:'admin'},
    }),201);
    await response(await f.request(f.member,issuePath+'/comments','POST',{body:'Подтверждена проверка выезда.'}),201);
    const afterPrivate=await eventually(getState,value=>value.comments.some(note=>note.includes('Подтверждена проверка выезда')));
    const commentsAfterRemoval=expectedNotes+3;
    assert.equal(afterPrivate.comments.length,commentsAfterRemoval);
    assert.ok(!afterPrivate.comments.some(value=>value.includes('Внутреннее согласование')));
    const {rows:[level]}=await f.db.pool.query<{id:string}>(`
      INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрытая проверка',ARRAY['user:'||$2]) RETURNING id`,
    [f.main.id,f.member.id]);
    await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE project_id=$1 AND number=1',[f.main.id,level!.id]);
    const restricted=await response(await f.request(f.admin,path+'/imports/'+requested.id),404);
    assert.deepEqual(restricted,await response(await f.request(f.admin,path+'/imports/'+randomUUID()),404));
    await response(await f.request(f.member,issuePath+'/comments','POST',{body:'Комментарий закрытой рабочей группы.'}),201);
    await eventually(async()=>f.db.pool.query("SELECT 1 FROM ecosystem_jobs WHERE kind='crm.comment' AND outcome='discarded'"),
      result=>result.rowCount===1);
    assert.equal((await getState()).comments.length,commentsAfterRemoval);
    await f.db.pool.query('UPDATE issues SET security_level_id=NULL WHERE project_id=$1 AND number=1',[f.main.id]);
    await response(await fetch(fixture,{method:'PATCH',headers:{'content-type':'application/json'},body:'{"denied":true}'}),200);
    await response(await f.request(f.member,issuePath+'/comments','POST',{body:'Подтверждена потеря доступа к CRM.'}),201);
    const connectionList=()=>f.request(f.admin,path+'/connections').then(result=>
      response<{items:{id:string;authorization:string;version:number}[]}>(result,200));
    const disconnected=await eventually(connectionList,value=>value.items[0]?.authorization==='required');
    assert.equal(disconnected.items[0]?.id,connection.id);
    const notice=await f.db.pool.query(`SELECT user_id FROM notifications WHERE system_notice='crm.authorization-required'`);
    assert.deepEqual(notice.rows.map(row=>row.user_id),[f.admin.id]);
    const disconnectedVersion=disconnected.items[0]!.version;
    await response(await f.request(f.admin,path+'/connections/'+connection.id,'PATCH',{version:disconnectedVersion,enabled:false}),200);
    await response(await f.request(f.admin,path+'/connections/'+connection.id,'PATCH',{version:connection.version,name:'Старая форма'}),409);
    await response(await f.request(f.member,issuePath+'/comments','POST',{body:'Это внутреннее сообщение после отключения.'}),201);
    await delay(350);
    assert.equal((await getState()).comments.length,commentsAfterRemoval);
    await response(await f.request(f.admin,path+'/connections/'+connection.id+'?version='+String(disconnectedVersion+1),'DELETE'),204);
    await response(await f.request(f.admin,path+'/imports/'+requested.id),404);
    await response(await f.request(f.admin,issuePath),200);
    await response(await f.request(f.admin,path+'/connections','POST',configuration),201);
    const audit=await f.db.pool.query('SELECT action,object_name FROM audit_entries WHERE action LIKE \'crm.%\'');
    assert.ok(audit.rows.some(row=>row.action==='crm.manage'));
    assert.doesNotMatch(JSON.stringify(audit.rows),/oauth-client-secret|fixture-bearer|provider-private-value/);
  });
}

test('a CRM agent links an existing issue, then ordered feedback mirrors status and comments once',async t=>{
  allowFixture(t);
  const f=await issueFixture(t);
  const base='/projects/'+f.main.id+'/crm';
  const recordId='458138';
  const secret='fixture-bearer-'+randomUUID();
  await response(await fetch(origin+'/fixture/'+recordId,{method:'PUT',headers:{'content-type':'application/json'},
    body:JSON.stringify({id:recordId,provider:'zendesk',token:secret,title:'Поставка после инцидента',description:null})}),200);
  const options=await response<{types:{id:string}[];statuses:{id:string;category:string}[]}>(await f.request(f.admin,f.options),200);
  const {rows:[account]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO users(name,email,service_account) VALUES('Транспортная поддержка',$1,true) RETURNING id`,[randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,account!.id]);
  const {rows:[elsewhere]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO users(name,email,service_account) VALUES('Другая площадка',$1,true) RETURNING id`,[randomUUID()+'@example.test']);
  const actors=await response<{items:{id:string}[]}>(await f.request(f.admin,base+'/actors'),200);
  assert.deepEqual(actors.items.map(item=>item.id),[account!.id]);
  assert.ok(!actors.items.some(actor=>actor.id===elsewhere!.id));
  const {id:connection}=await response<{id:string}>(await f.request(f.admin,base+'/connections','POST',{
    name:'Поддержка',provider:'zendesk',baseUrl:origin,statusMap:{done:'solved',todo:'open'},exportComments:true,importChanges:true,
    actorId:account!.id,typeId:options.types[0]!.id,credential:{kind:'token',token:secret},
  }),201);
  const issue=await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Согласовать возврат партии'}),201);
  const path=base+'/connections/'+connection;
  await response(await f.request(f.viewer,path+'/imports','POST',{recordId,issueKey:issue.key}),403);
  const record=await response<Link>(await f.request(f.member,path+'/imports','POST',{recordId,issueKey:issue.key}),202);
  assert.equal((await eventually(()=>f.request(f.member,base+'/imports/'+record.id).then(result=>response<Link>(result,200)),
    item=>item.state==='linked')).issueKey,issue.key);
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.main.id])).rowCount,1);
  const body='Перевозчик подтвердил повреждение упаковки.';
  const change={eventId:randomUUID(),recordId,occurredAt:new Date().toISOString(),status:'solved',
    comment:{id:'4188831974',body}};
  await response(await f.request(f.member,path+'/changes','POST',change),403);
  await response(await f.request(f.admin,path+'/changes','POST',{...change,occurredAt:'мусор'}),400);
  const {id:callbackId,secret:callbackToken}=await response<{id:string;secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Вебхук поддержки',scopes:['project:admin','write','read'],
  }),201);
  const callback=(edit:object)=>fetch(f.base+path+'/changes',{method:'POST',
    headers:{authorization:'Bearer '+callbackToken,'content-type':'application/json'},body:JSON.stringify(edit)});
  for (const edit of [change,change,{...change,eventId:randomUUID(),status:'open',occurredAt:'2026-03-01T04:30:00Z'}])
    await response(await callback(edit),202);
  const issuePath='/issues/'+issue.key;
  const done=options.statuses.find(status=>status.category==='done')!.id;
  await eventually(()=>f.request(f.member,issuePath).then(result=>response<{statusId:string}>(result,200)),value=>value.statusId===done);
  await eventually(()=>f.db.pool.query("SELECT FROM ecosystem_jobs WHERE kind='crm.feedback' AND outcome='done'"),
    value=>value.rowCount===2);
  const comments=await response<{items:{body:string}[]}>(await f.request(f.member,issuePath+'/comments'),200);
  assert.deepEqual(comments.items.map(item=>item.body),[body]);
  const remote=await response<State>(await fetch(origin+'/fixture/'+recordId),200);
  assert.deepEqual({comments:remote.comments,statuses:remote.statuses},{comments:[],statuses:[]});

  const jobs=f.app.get(EcosystemJobs);
  const holdRequest=randomUUID();
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  jobs.register('crm.feedback-test-hold',async()=>held);
  try {
    await f.db.transaction(tx=>jobs.enqueue(tx,f.main.id,'crm.feedback-test-hold',randomUUID(),holdRequest));
    await eventually(()=>f.db.pool.query('SELECT FROM ecosystem_jobs WHERE request_id=$1 AND attempts=1',[holdRequest]),
      value=>value.rowCount===1);
    await response(await callback({...change,status:'open',eventId:randomUUID(),
      occurredAt:new Date(Date.now()+1000).toISOString(),comment:{id:'4188831975',body:'Запрос после отзыва доступа.'}}),202);
    await response(await f.request(f.admin,'/profile/tokens/'+callbackId,'DELETE'),204);
  } finally {
    release();
  }
  await eventually(()=>f.db.pool.query("SELECT FROM ecosystem_jobs WHERE kind='crm.feedback' AND outcome='discarded'"),
    value=>value.rowCount===1);
  const unchanged=await response<{statusId:string}>(await f.request(f.member,issuePath),200);
  assert.equal(unchanged.statusId,done);
  const {rows:discarded}=await f.db.pool.query(`
    SELECT j.attempts,f.comment_body FROM ecosystem_jobs j JOIN crm_feedback f ON f.id=j.subject_id
    WHERE j.kind='crm.feedback' AND j.outcome='discarded'`);
  assert.deepEqual(discarded,[{attempts:1,comment_body:null}]);
});

test('Zendesk import rechecks an admitted Taskcup token after the provider response',async t=>{
  allowFixture(t);
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/crm';
  const recordId='759213';
  const secret='fixture-bearer-'+randomUUID();
  const fixture=origin+'/fixture/'+recordId;
  const fixtureHeaders={'content-type':'application/json'};
  await response(await fetch(fixture,{method:'PUT',headers:fixtureHeaders,
    body:JSON.stringify({provider:'zendesk',id:recordId,token:secret,title:'Оперативный контроль',description:null,holdRead:true})}),200);
  t.after(async()=>{await fetch(fixture,{method:'PATCH',headers:fixtureHeaders,body:'{"holdRead":false}'});});
  const options=await response<{types:{id:string}[]}>(await f.request(f.admin,f.options),200);
  const {rows:[actor]}=await f.db.pool.query<{id:string}>(
    "INSERT INTO users(name,email,service_account) VALUES('Импорт CRM',$1,true) RETURNING id",[randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,actor!.id]);
  const connection=await response<{id:string}>(await f.request(f.admin,path+'/connections','POST',{
    name:'Поддержка',provider:'zendesk',baseUrl:origin,statusMap:{},exportComments:false,
    actorId:actor!.id,typeId:options.types[0]!.id,credential:{kind:'token',token:secret},
  }),201);
  const token=await response<{id:string;secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Импорт обращения',scopes:['project:admin','write','read'],
  }),201);
  const endpoint=path+'/connections/'+connection.id+'/imports';
  const imported=await response<Link>(await fetch(f.base+endpoint,{
    method:'POST',headers:{...fixtureHeaders,authorization:'Bearer '+token.secret},body:JSON.stringify({recordId}),
  }),202);
  await eventually(async()=>response<{reads:number}>(await fetch(fixture),200),state=>state.reads===1);
  await response(await f.request(f.admin,'/profile/tokens/'+token.id,'DELETE'),204);
  await response(await fetch(fixture,{method:'PATCH',headers:fixtureHeaders,body:'{"holdRead":false}'}),200);
  const state=()=>f.request(f.admin,path+'/imports/'+imported.id).then(result=>response<Link>(result,200));
  const discarded=await eventually(state,record=>record.state==='access-revoked');
  assert.equal(discarded.issueKey,null);
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.main.id])).rowCount,0);
  const retried=await response<Link>(await f.request(f.admin,endpoint,'POST',{recordId}),202);
  assert.equal(retried.id,imported.id);
  assert.equal((await eventually(state,record=>record.state==='linked')).issueKey,'SHIP-1');
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.main.id])).rowCount,1);
  const absent=await response<Link>(await f.request(f.admin,endpoint,'POST',{recordId:'759214'}),202);
  const absentState=await eventually(async()=>response<Link>(
    await f.request(f.admin,path+'/imports/'+absent.id),200),record=>record.state==='source-missing');
  assert.equal(absentState.issueKey,null);
  await response(await fetch(fixture,{method:'PATCH',headers:fixtureHeaders,body:'{"denied":true}'}),200);
  const denied=await response<Link>(await f.request(f.admin,endpoint,'POST',{recordId:'759215'}),202);
  const deniedState=await eventually(async()=>response<Link>(
    await f.request(f.admin,path+'/imports/'+denied.id),200),record=>record.state==='access-revoked');
  assert.equal(deniedState.issueKey,null);
});

type Waiting={items:{kind:string;recordId:string;attempts:number;lastError:string|null}[]};
async function zendeskConnection(f:Awaited<ReturnType<typeof issueFixture>>,recordId:string,fixtureState:object,credential?:object) {
  const secret='fixture-bearer-'+randomUUID();
  await response(await fetch(origin+'/fixture/'+recordId,{method:'PUT',headers:{'content-type':'application/json'},
    body:JSON.stringify({id:recordId,provider:'zendesk',token:secret,title:'Перевозка с задержкой',description:null,...fixtureState})}),200);
  const options=await response<{types:{id:string}[];statuses:{id:string;category:string}[]}>(await f.request(f.admin,f.options),200);
  const {rows:[account]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO users(name,email,service_account) VALUES('Поддержка перевозок',$1,true) RETURNING id`,[randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,account!.id]);
  const base='/projects/'+f.main.id+'/crm';
  const connection=await response<{id:string;version:number}>(await f.request(f.admin,base+'/connections','POST',{
    name:'Поддержка '+recordId,provider:'zendesk',baseUrl:origin,statusMap:{done:'solved'},exportComments:true,
    actorId:account!.id,typeId:options.types[0]!.id,credential:credential??{kind:'token',token:secret},
  }),201);
  const patchFixture=(data:object)=>fetch(origin+'/fixture/'+recordId,{method:'PATCH',headers:{'content-type':'application/json'},
    body:JSON.stringify(data)}).then(result=>response<State>(result,200));
  return {base,connection,options,patchFixture,imports:base+'/connections/'+connection.id+'/imports'};
}

test('a CRM export outlives its retry budget, an outage and a DNS failure, stays visible to admins and is delivered once',async t=>{
  allowFixture(t);
  process.env.OUTBOUND_ALLOWLIST+=',crm-unresolvable.invalid';
  const f=await issueFixture(t);
  const recordId='601744';
  const crm=await zendeskConnection(f,recordId,{});
  const issue=await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Возврат повреждённой партии'}),201);
  const link=await response<Link>(await f.request(f.admin,crm.imports,'POST',{recordId,issueKey:issue.key}),202);
  await eventually(()=>f.request(f.admin,crm.base+'/imports/'+link.id).then(result=>response<Link>(result,200)),row=>row.state==='linked');
  await crm.patchFixture({down:true});
  await response(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:'Партия принята на повторную проверку.'}),201);
  const job=async(kind:string)=>(await f.db.pool.query<{id:string;attempts:number;outcome:string|null;leased:boolean}>(`
    SELECT id,attempts,outcome,lease_id IS NOT NULL AS leased FROM ecosystem_jobs WHERE kind=$1`,[kind])).rows[0];
  await eventually(()=>job('crm.comment'),row=>(row?.attempts??0)>=1 && !row?.leased);
  await f.db.pool.query("UPDATE ecosystem_jobs SET attempts=8,ready_at=now() WHERE kind='crm.comment' AND lease_id IS NULL");
  const exhausted=await eventually(()=>job('crm.comment'),row=>(row?.attempts??0)>=9 && !row?.leased);
  assert.equal(exhausted?.outcome,null,'an export was dropped after the attempt budget');
  await f.db.pool.query("UPDATE crm_connections SET base_url='https://crm-unresolvable.invalid' WHERE project_id=$1",[f.main.id]);
  const done=crm.options.statuses.find(status=>status.category==='done')!.id;
  await response(await f.request(f.member,'/issues/'+issue.key,'PATCH',{statusId:done}),200);
  const dns=await eventually(()=>job('crm.status'),row=>(row?.attempts??0)>=1 && !row?.leased);
  assert.equal(dns?.outcome,null,'an export was dropped after a DNS failure');
  await response(await f.request(f.member,crm.base+'/deliveries'),403);
  const waiting=await response<Waiting>(await f.request(f.admin,crm.base+'/deliveries'),200);
  assert.deepEqual(waiting.items.map(item=>[item.kind,item.recordId]).sort(),[['comment',recordId],['status',recordId]]);
  assert.ok(waiting.items.every(item=>item.lastError && !/provider-private-value/.test(item.lastError)),JSON.stringify(waiting));
  await f.db.pool.query("UPDATE crm_connections SET base_url=$2 WHERE project_id=$1",[f.main.id,origin]);
  await crm.patchFixture({down:false});
  await f.db.pool.query("UPDATE ecosystem_jobs SET ready_at=now()+interval '1 hour' WHERE kind IN ('crm.status','crm.comment')");
  await response(await f.request(f.member,crm.base+'/deliveries/retry','POST',{}),403);
  const retried=await response<{retried:number}>(await f.request(f.admin,crm.base+'/deliveries/retry','POST',{}),200);
  assert.equal(retried.retried,2);
  const delivered=await eventually(()=>crm.patchFixture({}),value=>value.comments.length===1 && value.statuses.length===1);
  assert.deepEqual(delivered.statuses,['solved']);
  assert.equal((await response<Waiting>(await f.request(f.admin,crm.base+'/deliveries'),200)).items.length,0);
});

test('a member import of a record the CRM forbids leaves the connection authorized; quota and 429 replies wait for Retry-After',async t=>{
  allowFixture(t);
  const f=await issueFixture(t);
  const recordId='601745';
  const crm=await zendeskConnection(f,recordId,{forbidden:true});
  const state=(id:string)=>f.request(f.member,crm.base+'/imports/'+id).then(result=>response<Link>(result,200));
  const denied=await response<Link>(await f.request(f.member,crm.imports,'POST',{recordId}),202);
  assert.equal((await eventually(()=>state(denied.id),row=>row.state!=='pending')).state,'access-revoked');
  const connections=await response<{items:{authorization:string}[]}>(await f.request(f.admin,crm.base+'/connections'),200);
  assert.equal(connections.items[0]?.authorization,'configured','one forbidden record disconnected the whole CRM');
  await crm.patchFixture({forbidden:false,quotaExceeded:true});
  const quota=await response<Link>(await f.request(f.member,crm.imports,'POST',{recordId}),202);
  await eventually(async()=>(await f.db.pool.query<{last_error:string|null}>(
    "SELECT last_error FROM ecosystem_jobs WHERE kind='crm.import' AND finished_at IS NULL")).rows[0],row=>row?.last_error==='crm-rate-limited');
  assert.equal((await state(quota.id)).state,'pending');
  await crm.patchFixture({quotaExceeded:false,rateLimited:1,retryAfter:'120'});
  await f.db.pool.query("UPDATE ecosystem_jobs SET ready_at=now() WHERE kind='crm.import' AND finished_at IS NULL");
  const deferred=await eventually(async()=>(await f.db.pool.query<{delay:number;attempts:number}>(`
    SELECT extract(epoch FROM ready_at-clock_timestamp())::float8 AS delay,attempts
    FROM ecosystem_jobs WHERE kind='crm.import' AND finished_at IS NULL AND lease_id IS NULL`)).rows[0],
  job=>job?.attempts===2);
  assert.ok(deferred!.delay>90,'HTTP Retry-After did not govern the next attempt');
  await f.db.pool.query("UPDATE ecosystem_jobs SET ready_at=now() WHERE kind='crm.import' AND finished_at IS NULL");
  assert.equal((await eventually(()=>state(quota.id),row=>row.state!=='pending')).state,'linked');
  assert.equal((await response<{items:{authorization:string}[]}>(await f.request(f.admin,crm.base+'/connections'),200)).items[0]?.authorization,'configured');
});

test('a revoked OAuth grant (RFC 6749 invalid_grant) requires reconnection instead of failing one record',async t=>{
  allowFixture(t);
  const f=await issueFixture(t);
  const recordId='601746';
  const crm=await zendeskConnection(f,recordId,{grantRevoked:true},{kind:'oauth',clientId:recordId,clientSecret:'oauth-client-secret-for-fixture'});
  const imported=await response<Link>(await f.request(f.admin,crm.imports,'POST',{recordId}),202);
  const connections=()=>f.request(f.admin,crm.base+'/connections').then(result=>response<{items:{authorization:string}[]}>(result,200));
  await eventually(connections,value=>value.items[0]?.authorization==='required');
  const notice=await f.db.pool.query(`SELECT user_id FROM notifications WHERE system_notice='crm.authorization-required'`);
  assert.deepEqual(notice.rows.map(row=>row.user_id),[f.admin.id]);
  assert.equal((await response<Link>(await f.request(f.admin,crm.base+'/imports/'+imported.id),200)).state,'access-revoked');
});

async function zendeskFeedback(t:TestContext,recordId:string) {
  allowFixture(t);
  const f=await issueFixture(t);
  const secret='fixture-bearer-'+randomUUID(),signing='provider-webhook-signing-'+randomUUID();
  await response(await fetch(origin+'/fixture/'+recordId,{method:'PUT',headers:{'content-type':'application/json'},
    body:JSON.stringify({id:recordId,provider:'zendesk',token:secret,title:'Повреждённая партия',description:null})}),200);
  const {types}=await response<{types:{id:string}[]}>(await f.request(f.admin,f.options),200);
  const {rows:[account]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO users(name,email,service_account) VALUES('Поддержка перевозок',$1,true) RETURNING id`,[randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[f.main.id,account!.id]);
  const base='/projects/'+f.main.id+'/crm';
  const connection=await response<{id:string}>(await f.request(f.admin,base+'/connections','POST',{
    name:'Поддержка',provider:'zendesk',baseUrl:origin,statusMap:{done:'solved'},exportComments:true,importChanges:true,
    actorId:account!.id,typeId:types[0]!.id,credential:{kind:'token',token:secret},webhookSecret:signing,
  }),201);
  const issue=await newPeerIssue(f,'Возврат партии клиенту');
  const link=await response<Link>(await f.request(f.admin,base+'/connections/'+connection.id+'/imports','POST',{recordId,issueKey:issue.key}),202);
  await eventually(()=>f.request(f.admin,base+'/imports/'+link.id).then(result=>response<Link>(result,200)),row=>row.state==='linked');
  const send=async (id:string,type:string,comment:object)=>{
    const time=new Date().toISOString();
    const body=JSON.stringify({id,type:'zen:event-type:ticket.'+type,time,detail:{id:recordId},
      event:{comment,meta:{sequence:{id:39313930383633,position:1}}}});
    await response(await fetch(f.base+'/crm/hooks/'+connection.id,{method:'POST',body,headers:{
      'content-type':'application/json','x-zendesk-webhook-signature-timestamp':time,
      'x-zendesk-webhook-signature':createHmac('sha256',signing).update(time+body).digest('base64'),
    }}),202);
  };
  const done=async (ids:string[])=>eventually(async()=> (await f.db.pool.query(`
    SELECT DISTINCT f.event_id FROM crm_feedback f JOIN ecosystem_jobs j ON j.subject_id=f.id
    WHERE f.record_id=$1 AND f.event_id=ANY($2) AND j.kind='crm.feedback' AND j.finished_at IS NOT NULL`,
  [link.id,ids.map(id=>'zendesk:'+id)])).rows,
  rows=>rows.length===ids.length);
  return {f,issue,send,done,connection,account:account!};
}

for (const [index,state] of ['archived','deleted','classified','account without edit','revised connection','previously discarded'].entries())
test('Zendesk redaction and retraction survive '+state,async t=>{
  const {f,issue,send,done,connection,account}=await zendeskFeedback(t,String(701770+index));
  const path='/issues/'+issue.key;
  const comments=(actor:typeof f.viewer)=>f.request(actor,path+'/comments').then(result=>response<Page<IssueComment>>(result,200));
  const original='Телефон 0888-111';
  const restricted='Адрес Лесная 222';
  const safe='Телефон ▇▇▇▇';
  await send('A1','comment_added',{id:'1',body:original,is_public:true});
  await send('A2','comment_added',{id:'2',body:restricted,is_public:true});
  await done(['A1','A2']);
  assert.deepEqual((await comments(f.viewer)).items.map(item=>item.body).sort(),[original,restricted].sort());
  if (state==='archived') await f.db.pool.query('UPDATE issues SET archived_at=clock_timestamp() WHERE id=$1',[issue.id]);
  if (state==='deleted') await f.db.pool.query('UPDATE issues SET deleted_at=clock_timestamp() WHERE id=$1',[issue.id]);
  if (state==='classified') {
    const {rows:[level]}=await f.db.pool.query<{id:string}>(`
      INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Только администраторы',ARRAY['role:admin']) RETURNING id`,[f.main.id]);
    await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[issue.id,level!.id]);
    await response(await f.request(f.viewer,path+'/comments'),404);
  }
  if (state==='account without edit')
    await f.db.pool.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",[f.main.id,account.id]);
  const moderate=async()=>{
    await send('R1','comment_redacted',{id:'1',body:safe});
    await send('P2','comment_made_private',{id:'2'});
  };
  if (state==='revised connection' || state==='previously discarded') {
    const jobs=f.app.get(EcosystemJobs),request=randomUUID();
    const held=gate();
    jobs.register('crm.feedback-test-hold',async()=>held.promise);
    await f.db.transaction(tx=>jobs.enqueue(tx,f.main.id,'crm.feedback-test-hold',randomUUID(),request));
    try {
      await eventually(()=>f.db.pool.query('SELECT FROM ecosystem_jobs WHERE request_id=$1 AND attempts=1',[request]),
        value=>value.rowCount===1);
      await moderate();
      if (state==='revised connection') {
        await f.db.pool.query('UPDATE crm_connections SET delivery_revision=delivery_revision+1 WHERE id=$1',[connection.id]);
      } else {
        await f.db.pool.query(`
          WITH discarded AS (
            UPDATE crm_feedback SET comment_body=NULL WHERE comment_operation<>'create' RETURNING id
          )
          UPDATE ecosystem_jobs SET outcome='discarded',finished_at=clock_timestamp()
          WHERE kind='crm.feedback' AND subject_id IN (SELECT id FROM discarded)`);
      }
    } finally {held.resolve();}
  } else await moderate();
  await done(['R1','P2']);
  await f.db.pool.query('UPDATE issues SET archived_at=NULL,deleted_at=NULL,security_level_id=NULL WHERE id=$1',[issue.id]);
  await moderate();
  if (state==='previously discarded') {
    await eventually(()=>comments(f.viewer),page=>page.items.length===1 && page.items[0]?.body===safe);
    await moderate();
    const {rowCount}=await f.db.pool.query(`
      SELECT FROM ecosystem_jobs j JOIN crm_feedback f ON j.subject_id=f.id
      WHERE j.kind='crm.feedback' AND f.comment_operation<>'create'`);
    assert.equal(rowCount,4,'each discarded moderation job can be recovered once');
  }
  assert.deepEqual((await comments(f.viewer)).items.map(item=>item.body),[safe]);
  const admin=await response<Page<IssueComment>>(await f.request(f.admin,path+'/comments?includeInternal=true'),200);
  assert.equal(admin.items.find(item=>item.body===restricted)?.internal,true);
  assert.ok(admin.items.every(item=>item.body!==original));
  assert.doesNotMatch(JSON.stringify(await response(await f.request(f.viewer,path+'/activity?kind=all'),200)),/0888-111|Лесная 222/);
});

test('a Zendesk withdrawal retains an existing Taskcup audience on the internal note',async t=>{
  const {f,issue,send,done}=await zendeskFeedback(t,'701779');
  const path='/issues/'+issue.key;
  const body='Адрес склада указан в договоре возврата';
  await send('A','comment_added',{id:'1',body,is_public:true});
  await done(['A']);
  const comments=async (actor:typeof f.admin) =>
    response<Page<IssueComment>>(await f.request(actor,path+'/comments?includeInternal=true'),200);
  const {items:[comment]}=await comments(f.admin);
  assert.ok(comment);
  const url=path+'/comments/'+comment.id;
  await response(await f.request(f.admin,url,'PATCH',{version:comment.version,body,visibility:{type:'role',id:'admin'}}),200);
  await send('P','comment_made_private',{id:'1'});
  await done(['P']);
  const {items:[note]}=await comments(f.admin);
  assert.equal(note?.id,comment.id);
  assert.equal(note?.body,body);
  assert.equal(note?.internal,true);
  assert.deepEqual(note?.visibility,{type:'role',id:'admin'});
  assert.deepEqual((await comments(f.member)).items,[]);
  const hidden=await response(await f.request(f.member,url),404);
  assert.deepEqual(hidden,await response(await f.request(f.member,path+'/comments/'+randomUUID()),404));
});

for (const direction of ['push','pull'] as const)
test('Zendesk moderation removes obsolete text from peer history and deliveries on '+direction,async t=>{
  const cluster=process.env.DATABASE_URL;
  const {f,issue,send,done}=await zendeskFeedback(t,direction==='push'?'701760':'701761');
  process.env.DATABASE_URL=cluster;
  const peer=await issueFixture(t);
  const other=await newPeerIssue(peer,issue.title),path='/issues/'+other.key;
  const link=direction==='push'?await pair(f,peer,issue,other,'taskcup'):await pair(peer,f,other,issue,'remote');
  const worker=direction==='push'?f:peer;
  const receiver=await webhookReceiver(t,({body,reply})=>reply.writeHead(200).end(JSON.stringify(body)));
  const webhook=await subscribe(peer,receiver.url,{events:['issue.commented','issue.comment.edited']});
  const journal=webhookPath(peer)+'/'+webhook.id+'/deliveries';
  const log=()=>peer.request(peer.admin,journal).then(result=>response<Page<WebhookDelivery>>(result,200));
  const detail=(id:string)=>peer.request(peer.admin,journal+'/'+id).then(result=>response<WebhookDeliveryDetail>(result,200));
  const list=()=>peer.request(peer.viewer,path+'/comments').then(result=>response<Page<IssueComment>>(result,200));
  const marker=/0888-111|Лесная 222/;
  await send('A1','comment_added',{id:'1',body:'Телефон 0888-111',is_public:true});
  await send('A2','comment_added',{id:'2',body:'Адрес Лесная 222',is_public:true});
  await done(['A1','A2']);
  await wake(worker);
  const {items}=await eventually(list,page=>page.items.length===2);
  const command=path+'/peer-site-sync/comments/'+items[0]!.id+'/redaction';
  const redaction={body:'Вымарано',version:items[0]!.version,redactedAt:new Date().toISOString().replace('Z','000Z')};
  const {secret}=await response<{secret:string}>(await peer.request(peer.viewer,'/profile/tokens','POST',
    {name:'Чтение комментариев связанной задачи',scopes:['read','write']}),201);
  await response(await fetch(peer.base+command,{method:'PUT',body:JSON.stringify(redaction),headers:{
    authorization:'Bearer '+secret,'x-taskcup-request':'1','content-type':'application/json',
  }}),403);
  await response(await peer.request(peer.admin,path+'/peer-site-sync/comments/мусор/redaction','PUT',redaction),400);
  for (const comment of items) {
    assert.match(comment.body,marker);
    await response(await peer.request(peer.admin,path+'/comments/'+comment.id,'PATCH',
      {version:comment.version,body:comment.body+' — уточнено у получателя'}),200);
  }
  const before=await eventually(log,page=>page.items.filter(item=>item.status==='delivered').length===4);
  for (const delivery of before.items) assert.match(JSON.stringify(await detail(delivery.id)),marker);
  assert.match(JSON.stringify(await response(await peer.request(peer.viewer,path+'/history'),200)),marker);
  const safe='Телефон ▇▇▇▇';
  await send('R1','comment_redacted',{id:'1',body:safe});
  await send('P2','comment_made_private',{id:'2'});
  await done(['R1','P2']);
  const previous=(await link.read()).lastSyncedAt;
  await wake(worker);
  await eventually(link.read,state=>state.state==='synced' && state.lastSyncedAt!==previous);
  assert.deepEqual((await list()).items.map(item=>item.body),[safe]);
  for (const suffix of ['/history','/activity?kind=all','/activity?kind=history'])
    assert.doesNotMatch(JSON.stringify(await response(await peer.request(peer.viewer,path+suffix),200)),marker,suffix);
  for (const delivery of before.items) {
    const after=await detail(delivery.id);
    assert.doesNotMatch(JSON.stringify(after),marker);
    assert.equal(after.attempts[0]?.responseBody,null);
  }
});

async function withIdlePeerPair(worker:Awaited<ReturnType<typeof issueFixture>>,bindingId:string,write:(client:PoolClient)=>Promise<unknown>) {
  await eventually(()=>worker.db.transaction(async ({client})=>{
    // Lock the site used for claims after its current reconciliation has finished.
    const idle=await client.query(`SELECT FROM peer_sites s JOIN peer_sync_bindings b ON b.site_id=s.id
      WHERE b.id=$1 AND s.sync_lease_id IS NULL FOR UPDATE OF s SKIP LOCKED`,[bindingId]);
    if (!idle.rowCount) return false;
    await write(client);
    return true;
  }),Boolean);
}

for (const [i,state] of ['archived','deleted','classified'].entries())
for (const [j,direction] of ['push','pull','legacy pull'].entries())
test('paired Taskcup applies Zendesk moderation before restoring '+state+' source on '+direction,async t=>{
  const cluster=process.env.DATABASE_URL;
  const {f,issue,send,done}=await zendeskFeedback(t,String(712030+3*i+j));
  process.env.DATABASE_URL=cluster;
  const peer=await issueFixture(t);
  const target=await newPeerIssue(peer,issue.title);
  const {binding}=direction==='push'?await pair(f,peer,issue,target,'taskcup'):await pair(peer,f,target,issue,'remote');
  const worker=direction==='push'?f:peer;
  const path='/issues/'+target.key;
  const list=()=>peer.request(peer.viewer,path+'/comments').then(result=>response<Page<IssueComment>>(result,200));
  const privateText='Личный номер договора 128-55';
  const original='Телефон 088-372-124';
  const safe='Телефон вымаран';
  const retained='Получена накладная';
  for (const [id,body] of [original,privateText,retained].entries())
    await send('A'+id,'comment_added',{id:String(id),body,is_public:true});
  await done(['A0','A1','A2']);
  await wake(worker);
  const {items}=await eventually(list,page=>page.items.length===3);
  const copy=items.find(c=>c.body===original)!,withdrawn=items.find(c=>c.body===privateText)!;
  await response(await peer.request(peer.admin,path+'/comments/'+withdrawn.id,'PATCH',{version:withdrawn.version,body:privateText+' — уточнено'}),200);
  await response(await peer.request(peer.admin,path+'/comments/'+copy.id,'PATCH',{version:copy.version,body:original+' — уточнено'}),200);
  assert.match(JSON.stringify(await response(await peer.request(peer.viewer,path+'/history'),200)),/088-372-124/);
  const saved=(await worker.db.pool.query<{local_id:string;local_hash:string;remote_hash:string}>(`
    SELECT local_id,local_hash,remote_hash FROM peer_sync_items WHERE kind='comment'`)).rows;
  if (state==='archived') await f.db.pool.query('UPDATE issues SET archived_at=clock_timestamp() WHERE id=$1',[issue.id]);
  if (state==='deleted') await f.db.pool.query('UPDATE issues SET deleted_at=clock_timestamp() WHERE id=$1',[issue.id]);
  if (state==='classified') {
    const {rows:[level]}=await f.db.pool.query<{id:string}>(`
      INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрытая накладная',ARRAY['user:'||$2::text]) RETURNING id`,[f.main.id,f.outsider.id]);
    await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[issue.id,level!.id]);
  }
  if (direction==='legacy pull') {
    // Recreate exactly the receipt columns stored by the earlier, one-way pull worker.
    await withIdlePeerPair(worker,binding.id,client=>client.query(`
      WITH original AS (DELETE FROM peer_sync_items WHERE binding_id=$1 AND kind='comment' RETURNING *)
      INSERT INTO peer_sync_items(binding_id,kind,local_id,remote_id,origin,local_hash,remote_hash)
      SELECT binding_id,kind,local_id,remote_id,origin,local_hash,remote_hash FROM original`,[binding.id]));
  }
  await send('R','comment_redacted',{id:'0',body:safe});
  await send('P','comment_made_private',{id:'1'});
  await done(['R','P']);
  await wake(worker);
  // Pin the pair's durable copies and revisions, including rows hidden from an HTTP reader.
  const snapshot=async()=> (await peer.db.pool.query<{body:string;history:boolean}>(`
    SELECT c.body,EXISTS(SELECT FROM issue_history h WHERE h.issue_id=$1 AND h.field=ANY($2)) AS history
    FROM issue_comments c WHERE c.issue_id=$1 ORDER BY c.body`,[target.id,[copy.id,withdrawn.id].map(id=>'commentBody.'+id)])).rows;
  const clean=await eventually(snapshot,rows=>rows.length===2 && !rows.some(row=>row.history || row.body.includes('088-372') || row.body===privateText));
  assert.ok(clean.some(row=>row.body===retained));
  assert.ok(clean.some(row=>row.body===(state==='archived'?safe:'▇▇▇▇')));
  if (state==='classified') {
    // A worker can lose its acknowledgement just after the other Taskcup purges the copy.
    await withIdlePeerPair(worker,binding.id,client=>client.query(`UPDATE peer_sync_items i SET local_hash=s.local_hash,remote_hash=s.remote_hash
      FROM jsonb_to_recordset($1::jsonb) s(local_id uuid,local_hash text,remote_hash text)
      WHERE i.binding_id=$2 AND i.local_id=s.local_id AND i.kind='comment'`,[JSON.stringify(saved),binding.id]));
  }
  await f.db.pool.query('UPDATE issues SET archived_at=NULL,deleted_at=NULL,security_level_id=NULL WHERE id=$1',[issue.id]);
  await wake(worker);
  const restored=await eventually(list,page=>page.items.length===2 && page.items.some(c=>c.body===safe));
  assert.deepEqual(restored.items.map(c=>c.body).sort(),[safe,retained].sort());
  assert.doesNotMatch(JSON.stringify(await response(await peer.request(peer.viewer,path+'/history'),200)),/088-372-124|128-55/);
});

test('peer moderation receipts cannot disclose a later ordinary edit or identify a hidden issue to another reader',async t=>{
  const {f,issue,send,done}=await zendeskFeedback(t,'712099');
  const token=async(user:typeof f.viewer)=>(await response<{secret:string}>(await f.request(user,'/profile/tokens','POST',
    {name:'Чтение выданной копии',scopes:['read']}),201)).secret;
  const reader=await token(f.member),other=await token(f.viewer);
  const headers=(secret:string)=>({authorization:'Bearer '+secret,'x-taskcup-request':'1','content-type':'application/json'});
  const old='Заказ 25-42, двор три';
  await send('A','comment_added',{id:'1',body:old,is_public:true});
  await done(['A']);
  const list=await response<Page<{id:string;moderationReceipt:string}>>(await fetch(f.base+'/issues/'+issue.key+'/peer-site-sync/comments',
    {headers:headers(reader)}),200);
  const copy=list.items[0]!;
  assert.ok(copy.moderationReceipt);
  const query=(secret:string,body:object,status=200)=>fetch(f.base+'/peer-sync/changes/comment-moderation',{
    method:'POST',headers:headers(secret),body:JSON.stringify(body),
  }).then(r=>response<{id:string;body?:string}[]>(r,status));
  const input={projects:[f.main.id],issueId:issue.id,copies:[{id:copy.id,receipt:copy.moderationReceipt}]};
  await send('R','comment_redacted',{id:'1',body:'Двор вымаран'});
  await done(['R']);
  const {items:[redacted]}=await response<Page<IssueComment>>(await f.request(f.admin,'/issues/'+issue.key+'/comments'),200);
  const later='Новый адрес, для внутренней группы';
  await response(await f.request(f.admin,'/issues/'+issue.key+'/comments/'+copy.id,'PATCH',{version:redacted!.version,body:later}),200);
  await f.db.pool.query('UPDATE issues SET archived_at=clock_timestamp() WHERE id=$1',[issue.id]);
  assert.deepEqual((await query(reader,input)).map(row=>row.body),['▇▇▇▇']);
  assert.deepEqual(await query(other,input),[]);
  assert.deepEqual(await query(reader,{...input,issueId:randomUUID()}),[]);
  assert.deepEqual(await query(reader,{...input,copies:[{id:randomUUID(),receipt:copy.moderationReceipt}]}),[]);
  await query(reader,{...input,issueId:'нет-номера'},400);
  const {rows:[level]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Только диспетчер',ARRAY['user:'||$2::text]) RETURNING id`,
  [f.main.id,f.outsider.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[issue.id,level!.id]);
  const unverified={...input,copies:[{id:copy.id,previousHash:'0'.repeat(64)}]};
  assert.deepEqual(await query(reader,unverified),await query(reader,{...unverified,issueId:randomUUID()}));
});

const hookExamples=[
  ['zendesk','999993','solved','https://developer.zendesk.com/api-reference/webhooks/event-types/ticket-events/#comment-created'],
  ['hubspot','999994','4','https://developers.hubspot.com/docs/api-reference/webhooks-webhooks-v3/guide'],
  ['salesforce','500ZZ000000ab02YAA','Closed','https://developer.salesforce.com/docs/platform/api/guide/sforce-api-om-outboundmessaging-wsdl.html'],
  ['servicenow','00000000000000000000000000000002','6','https://www.servicenow.com/docs/r/api-reference/web-services/c_ScriptingOutboundREST.html'],
] as const;
for (const [provider,recordId,doneStatus,docs] of hookExamples)
test(provider+' '+docs+' accepts provider events, validates malformed changes and preserves the comment audience',async t=>{
  allowFixture(t);
  const f=await issueFixture(t);
  const secret='fixture-bearer-'+randomUUID();
  const signing='provider-webhook-signing-'+randomUUID();
  await response(await fetch(origin+'/fixture/'+recordId,{method:'PUT',headers:{'content-type':'application/json'},
    body:JSON.stringify({id:recordId,provider,token:secret,title:'Повреждённая партия',description:null})}),200);
  const options=await response<{types:{id:string}[];statuses:{id:string;category:string}[]}>(await f.request(f.admin,f.options),200);
  const {rows:[account]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO users(name,email,service_account) VALUES('Обратная связь CRM',$1,true) RETURNING id`,[randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[f.main.id,account!.id]);
  const base='/projects/'+f.main.id+'/crm';
  const connection=await response<{id:string;webhookConfigured:boolean}>(await f.request(f.admin,base+'/connections','POST',{
    name:'Поддержка '+provider,provider,baseUrl:origin,statusMap:{done:doneStatus},exportComments:true,
    importChanges:true,actorId:account!.id,typeId:options.types[0]!.id,credential:{kind:'token',token:secret},webhookSecret:signing,
    ...provider==='hubspot'&&{portalId:'99999'},
  }),201);
  assert.equal(connection.webhookConfigured,true);
  assert.doesNotMatch(JSON.stringify(connection),new RegExp(signing));
  const issue=await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Возврат партии клиенту'}),201);
  const link=await response<Link>(await f.request(f.admin,base+'/connections/'+connection.id+'/imports','POST',{recordId,issueKey:issue.key}),202);
  await eventually(()=>f.request(f.admin,base+'/imports/'+link.id).then(result=>response<Link>(result,200)),row=>row.state==='linked');
  const hook='/crm/hooks/'+connection.id;
  const send=(raw:string,headers:Record<string,string>)=>fetch(f.base+hook,{method:'POST',body:raw,headers:{'content-type':'application/json',...headers}});
  const sign=(raw:string,shift=0):Record<string,string>=>{
    if (provider==='zendesk') {
      const timestamp=new Date(Date.now()+shift).toISOString();
      return {'x-zendesk-webhook-signature-timestamp':timestamp,
        'x-zendesk-webhook-signature':createHmac('sha256',signing).update(timestamp+raw).digest('base64')};
    }
    if (provider==='servicenow' || provider==='salesforce') {
      const timestamp=String(Math.floor((Date.now()+shift)/1000));
      return {'x-taskcup-crm-timestamp':timestamp,
        'x-taskcup-crm-signature':'sha256='+createHmac('sha256',signing).update(timestamp+'.'+raw).digest('hex')};
    }
    const timestamp=String(Date.now()+shift);
    return {'x-hubspot-request-timestamp':timestamp,'x-hubspot-signature-v3':
      createHmac('sha256',signing).update('POST'+'http://taskcup.test/api'+hook+raw+timestamp).digest('base64')};
  };
  const updated=new Date().toISOString();
  const privateBody='Сумма компенсации требует внутреннего согласования.';
  if (provider==='salesforce') {
    const soap=`<?xml version="1.0" encoding="UTF-8"?>
      <soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
        xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:sf="urn:sobject.enterprise.soap.sforce.com">
      <soapenv:Body><notifications xmlns="http://soap.sforce.com/2005/09/outbound">
        <OrganizationId>00D000000000001AAA</OrganizationId><ActionId>04k000000000001AAA</ActionId>
        <SessionId xsi:nil="true"/><EnterpriseUrl>https://support.example.test/services/Soap/c/61.0</EnterpriseUrl>
        <PartnerUrl>https://support.example.test/services/Soap/u/61.0</PartnerUrl>
        <Notification><Id>04l000000000001AAA</Id><sObject xsi:type="sf:Case">
          <sf:Id>${recordId}</sf:Id><sf:Status>Closed</sf:Status><sf:LastModifiedDate>${updated}</sf:LastModifiedDate>
        </sObject></Notification>
      </notifications></soapenv:Body></soapenv:Envelope>`;
    const outbound=(body:string,key:string)=>fetch(f.base+hook+'?key='+encodeURIComponent(key),{
      method:'POST',headers:{'content-type':'text/xml; charset=UTF-8',soapaction:'""'},body,
    });
    await t.test('missing and wrong SOAP keys return the same authentication error',async()=>{
      const wrong=await response(await outbound(soap,'wrong-secret'),401);
      assert.deepEqual(await response(await outbound(soap,''),401),wrong);
    });
    await response(await outbound(soap.replace(updated,'не-дата'),signing),400);
    await t.test('invalid SOAP timestamps are rejected before reaching PostgreSQL',async()=>{
      for (const time of ['0000-01-01T00:00:00Z','2026-01-01T00:00:00+99:99','2026-01-01T00:00:00+23:59'])
        await response(await outbound(soap.replace(updated,time),signing),400);
    });
    await t.test('invalid Salesforce relay timestamps are rejected before reaching PostgreSQL',async()=>{
      const raw=JSON.stringify({Id:recordId,LastModifiedDate:'0000-01-01T00:00:00Z',Status:'Closed'});
      await response(await send(raw,sign(raw)),400);
    });
    await response(await outbound(soap.replace('<?xml version="1.0" encoding="UTF-8"?>','<!DOCTYPE x [<!ENTITY z "private">]>'),signing),400);
    for (let attempt=0;attempt<2;attempt++) {
      const accepted=await outbound(soap,signing);
      assert.equal(accepted.status,200,await accepted.clone().text());
      assert.match(accepted.headers.get('content-type')??'',/^text\/xml/);
      assert.match(await accepted.text(),/<Ack>true<\/Ack>/);
    }
  } else {
    const hubspot=(occurredAt:number)=>JSON.stringify([{eventId:41920,subscriptionType:'ticket.propertyChange',objectId:Number(recordId),
      propertyName:'hs_pipeline_stage',propertyValue:'4',occurredAt,portalId:99999}]);
    const status=provider==='zendesk'
      ? JSON.stringify({id:'01HQZ8',type:'zen:event-type:ticket.status_changed',time:updated,
        detail:{id:recordId},event:{current:'SOLVED',previous:'OPEN'}})
      : provider==='hubspot' ? hubspot(Date.now()) : JSON.stringify({
        sys_id:recordId,sys_mod_count:'12',sys_updated_on:updated.slice(0,19).replace('T',' '),state:doneStatus,work_notes:privateBody,
      });
    await response(await send(status,sign(status,-10*60_000)),401);
    await response(await f.request(f.admin,hook,'POST',JSON.parse(status)),401);
    if (provider==='hubspot') {
      const invalid=hubspot(8_640_000_000_000_001);
      await response(await send(invalid,sign(invalid)),400);
    }
    if (provider==='zendesk' || provider==='servicenow') await t.test('invalid native and API timestamps return 400',async()=>{
      const times=provider==='zendesk'
        ? ['0000-01-01T00:00:00Z','2026-01-01T00:00:00+99:99','2026-01-01T00:00:00-16:30','2026-02-30T00:00:00Z']
        : ['0000-01-01 00:00:00','2026-02-30 00:00:00','2026-01-01 00:00:00+99:99','1'];
      for (const time of times) {
        const change=JSON.stringify({...JSON.parse(status),[provider==='zendesk'?'time':'sys_updated_on']:time});
        await response(await send(change,sign(change)),400);
        await response(await f.request(f.admin,base+'/connections/'+connection.id+'/changes','POST',
          {eventId:'invalid-'+time,recordId,occurredAt:time,status:doneStatus}),400);
      }
    });
    await response(await send(status,sign(status)),202);
    await response(await send(status,sign(status)),202);
  }
  const done=options.statuses.find(item=>item.category==='done')!.id;
  await eventually(()=>f.request(f.member,'/issues/'+issue.key).then(result=>response<{statusId:string}>(result,200)),value=>value.statusId===done);
  assert.equal((await f.db.pool.query("SELECT FROM crm_feedback WHERE event_id LIKE $1",[provider+':%'])).rowCount,1);
  if (provider==='hubspot') await t.test('HubSpot pipeline webhooks do not import internal notes or conversation comments',async()=>{
    const raw=JSON.stringify([{eventId:41921,subscriptionType:'conversation.newMessage',objectId:Number(recordId),
      occurredAt:Date.now(),messageType:'COMMENT',body:privateBody}]);
    await response(await send(raw,sign(raw)),202);
    assert.deepEqual((await response<Page<IssueComment>>(await f.request(f.admin,'/issues/'+issue.key+'/comments?includeInternal=true'),200)).items,[]);
  });
  if (provider!=='hubspot') {
    const publicBody='Клиент подтвердил получение замены.';
    const note=(id:number,body:string,isPublic:boolean)=>provider==='zendesk'
      ? JSON.stringify({id:'01HQZ'+id,type:'zen:event-type:ticket.comment_added',time:updated,
        detail:{id:recordId},event:{comment:{id,body,is_public:isPublic}}})
      : provider==='salesforce' ? JSON.stringify({Id:recordId,LastModifiedDate:updated,
        CaseComment:{Id:'00aRM00000'+String(id)+'YAI',CommentBody:body,IsPublished:isPublic}})
      : JSON.stringify({sys_id:recordId,sys_mod_count:id,sys_updated_on:updated,comments:body});
    const publicNote=note(58813,publicBody,true);
    await response(await send(publicNote,sign(publicNote)),202);
    if (provider!=='servicenow') {
      const internal=note(58812,privateBody,false);
      await response(await send(internal,sign(internal)),202);
      await response(await send(internal,sign(internal)),202);
    }
    const path='/issues/'+issue.key;
    const comments=(actor:typeof f.member,query='')=>f.request(actor,path+'/comments'+query).then(result=>response<Page<IssueComment>>(result,200));
    const activity=async (actor:typeof f.member)=>{
      const page=await response<Page<IssueActivityItem>>(await f.request(actor,path+'/activity?kind=comments'),200);
      return page.items.flatMap(item=>item.kind==='comment'?[item.comment]:[]);
    };
    const member=await eventually(()=>activity(f.member),items=>items.length===2);
    const internal=member.find(item=>item.body===privateBody)!;
    assert.ok(internal);
    assert.equal(internal.internal,true);
    assert.deepEqual((await comments(f.viewer)).items.map(item=>item.body),[publicBody]);
    assert.deepEqual(await response(await f.request(f.viewer,path+'/comments/'+internal.id),404),
      await response(await f.request(f.viewer,path+'/comments/'+randomUUID()),404));
    assert.equal((await response<{body:string}>(await f.request(f.member,path+'/comments/'+internal.id),200)).body,privateBody);
    assert.doesNotMatch(JSON.stringify(await response(await f.request(f.viewer,path+'/activity'),200)),new RegExp(privateBody));
    assert.equal((await f.db.pool.query("SELECT FROM outbox_events WHERE payload->>'commentId'=$1",[internal.id])).rowCount,0);
    await t.test('the legacy and peer comment lists omit private notes even for an admitted Taskcup peer',async()=>{
      const {secret}=await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',
        {name:'Токен прежней версии Taskcup',scopes:['read','write']}),201);
      const headers={authorization:'Bearer '+secret};
      const legacy=await response<Page<IssueComment>>(await fetch(f.base+path+'/comments?limit=100',{headers}),200);
      assert.deepEqual(legacy.items.map(item=>item.body),[publicBody]);
      assert.deepEqual((await comments(f.viewer,'?includeInternal=true')).items.map(item=>item.body),[publicBody]);
      assert.equal((await comments(f.admin,'?includeInternal=true')).items.find(item=>item.id===internal.id)?.internal,true);
      await response(await f.request(f.admin,path+'/comments?includeInternal=всё'),400);
      const peer=await response<Page<IssueComment>>(await fetch(f.base+path+'/peer-site-sync/comments',{headers}),200);
      assert.deepEqual(peer.items.map(item=>item.body),[publicBody]);
      const search='/query/search?'+new URLSearchParams({q:'text ~ "согласования"'});
      assert.deepEqual((await response<Page<unknown>>(await f.request(f.member,search),200)).items,[]);
      const mcp=await issueToolClient(f,f.member,['read']);
      assert.deepEqual((await mcp<Page<IssueComment>>('listIssueComments',{issueKey:issue.key})).items.map(item=>item.body),[publicBody]);
    });
    await t.test('an administrator can edit and delete an internal note, with version and audience checks',async()=>{
      const patch=(actor:typeof f.member,id:string,version:number)=>f.request(actor,path+'/comments/'+id,'PATCH',{version,body:'Обновление только для поддержки.'});
      assert.deepEqual(await response(await patch(f.viewer,internal.id,1),404),await response(await patch(f.viewer,randomUUID(),1),404));
      await response(await patch(f.member,internal.id,1),403);
      const saved=await response<IssueComment>(await patch(f.admin,internal.id,1),200);
      assert.equal(saved.version,2);
      assert.equal(saved.internal,true);
      assert.equal(saved.body,'Обновление только для поддержки.');
      await response(await patch(f.admin,internal.id,1),409);
      await response(await f.request(f.member,path+'/comments/'+internal.id,'DELETE'),403);
      await response(await f.request(f.admin,path+'/comments/'+internal.id,'DELETE'),204);
      assert.deepEqual((await activity(f.member)).map(item=>item.body),[publicBody]);
      assert.equal((await f.db.pool.query("SELECT FROM outbox_events WHERE payload->>'commentId'=$1",[internal.id])).rowCount,0);
    });
    const accept=async (value:string)=>response(await send(value,sign(value)),202);
    const event=(id:string,type:string,comment:object)=>JSON.stringify({id,type:'zen:event-type:ticket.'+type,
      time:new Date().toISOString().replace(/Z$/,'554213Z'),detail:{id:recordId},
      event:{comment,meta:{sequence:{id:39313930383633,position:1}}}});
    if (provider==='salesforce') await t.test('unpublishing a Salesforce CaseComment removes the public copy',async()=>{
      const unpublished=note(58813,publicBody,false);
      await accept(unpublished);
      await accept(unpublished);
      await eventually(()=>comments(f.viewer),value=>value.items.length===0);
      assert.equal((await activity(f.member)).find(item=>item.body===publicBody)?.internal,true);
    });
    if (provider==='zendesk') await t.test('Zendesk redaction removes old text from public search, history and webhook attempts',async t=>{
      const receiver=await webhookReceiver(t,({body,reply})=>reply.writeHead(200).end(JSON.stringify(body)));
      const webhook=await subscribe(f,receiver.url,{events:['issue.commented','issue.comment.edited']});
      const journal=webhookPath(f)+'/'+webhook.id+'/deliveries';
      const log=()=>f.request(f.admin,journal).then(result=>response<Page<WebhookDelivery>>(result,200));
      const detail=(id:string)=>f.request(f.admin,journal+'/'+id).then(result=>response<WebhookDeliveryDetail>(result,200));
      const original='Номертерминала указан в журнале отгрузки.';
      const edited='Номертерминала подтверждён складским оператором.';
      await accept(note(58815,original,true));
      const first=await eventually(()=>comments(f.viewer),value=>value.items.some(item=>item.body===original));
      const publicComment=first.items.find(item=>item.body===original)!;
      const url=path+'/comments/'+publicComment.id;
      await response(await f.request(f.admin,url,'PATCH',{version:publicComment.version,body:edited}),200);
      const search='/query/search?'+new URLSearchParams({q:'text ~ "номертерминала"'});
      assert.equal((await response<Page<unknown>>(await f.request(f.viewer,search),200)).items.length,1);
      const before=await eventually(log,value=>value.items.filter(item=>item.status==='delivered').length===2);
      for (const delivery of before.items) assert.match(JSON.stringify(await detail(delivery.id)),/Номертерминала/);
      await accept(event('redact-public','comment_redacted',{id:'58815',body:'▇▇▇▇ подтверждён складским оператором.'}));
      const get=()=>f.request(f.viewer,url).then(result=>response<IssueComment>(result,200));
      const redacted=await eventually(get,value=>value.body.startsWith('▇▇▇▇'));
      assert.equal(redacted.id,publicComment.id);
      assert.deepEqual((await response<Page<unknown>>(await f.request(f.viewer,search),200)).items,[]);
      assert.doesNotMatch(JSON.stringify(await response(await f.request(f.admin,path+'/history'),200)),/Номертерминала/);
      for (const delivery of before.items) {
        const after=await detail(delivery.id);
        assert.doesNotMatch(JSON.stringify(after),/Номертерминала/);
        assert.equal(after.attempts[0]?.responseBody,null);
      }
      await accept(event('private-redacted','comment_made_private',{id:'58815'}));
      await eventually(()=>comments(f.viewer),value=>value.items.every(item=>item.id!==publicComment.id));
    });
    if (provider==='zendesk') await t.test('Zendesk comment_made_private and comment_redacted retract and scrub imported comments',async()=>{
      const privacy=event('privacy-1','comment_made_private',{id:'58813'});
      await accept(privacy);
      await accept(privacy);
      await eventually(()=>comments(f.viewer),value=>value.items.length===0);
      const moved=(await activity(f.member)).find(item=>item.body===publicBody);
      assert.equal(moved?.internal,true);
      const redact=event('redact-1','comment_redacted',{id:'58813',body:'Клиент подтвердил получение ▇▇▇▇.'});
      await accept(redact);
      await eventually(()=>activity(f.member),value=>value.some(item=>item.body.endsWith('▇▇▇▇.')));
      assert.doesNotMatch(JSON.stringify(await activity(f.member)),new RegExp(publicBody));
      await accept(event('privacy-2','comment_made_private',{id:'58814'}));
      await accept(event('redact-2','comment_redacted',{id:'58814',body:'Номер заказа ▇▇▇▇'}));
      await accept(note(58814,'Номер заказа 7329',true));
      const safe=await eventually(()=>activity(f.member),value=>value.some(item=>item.body==='Номер заказа ▇▇▇▇'));
      const late=safe.find(item=>item.body==='Номер заказа ▇▇▇▇');
      assert.equal(late?.internal,true);
      assert.equal((await f.db.pool.query("SELECT FROM outbox_events WHERE payload->>'commentId'=$1",[late.id])).rowCount,0);
      assert.deepEqual((await comments(f.viewer)).items,[]);
      assert.doesNotMatch(JSON.stringify(safe),/7329/);
    });
  }
});
