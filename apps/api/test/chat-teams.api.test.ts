import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import type {TestContext} from 'node:test';
import {crc32} from 'node:zlib';
import test from 'node:test';
import {ChatDeliveryQueue} from '../src/modules/chat/delivery-queue';
import {ChatDirectory} from '../src/modules/chat/directory';
import {ChatTeamsHttp} from '../src/modules/chat/teams-protocol';
import {ChatTeamsProvider} from '../src/modules/chat/teams-provider';
import {until} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

test('Teams Bot Connector rejects unauthenticated, malformed and unknown installations (learn.microsoft.com/bot-framework-rest-connector-authentication)',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const tenantId=randomUUID(),appId=randomUUID();
  const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',{
    provider:'teams',name:'Поддержка склада',appId,tenantId,clientSecret:randomUUID(),
  }),201);
  const activity={
    type:'message',id:'1681234567890',timestamp:'2025-05-07T08:12:34.123Z',serviceUrl:'https://smba.trafficmanager.net/emea/',
    channelId:'msteams',from:{id:'29:Ar9MTk5',name:'Александра',aadObjectId:randomUUID()},
    recipient:{id:'28:'+appId,name:'Taskcup'},
    conversation:{conversationType:'personal',id:'a:2Di-0T8',tenantId,isGroup:false},
    channelData:{tenant:{id:tenantId}},text:'/taskcup link',textFormat:'plain',
  };
  const send=(installationId:string,body:unknown,authorization?:string)=>fetch(f.base+'/chat/teams/'+installationId+'/activities',{
    method:'POST',headers:{'content-type':'application/json',...(authorization?{authorization}:{})},body:JSON.stringify(body),
  });
  const denied=await response<{error:{code:string}}>(await send(id,activity),401);
  assert.equal(denied.error.code,'CHAT_TEAMS_AUTH');
  await response(await send(id,activity,'Bearer has.invalid.parts'),401);
  await response(await send(id,{...activity,channelData:{tenant:{id:5}}},'Bearer has.invalid.parts'),400);
  await response(await send('garbage',activity,'Bearer has.invalid.parts'),400);
  await response(await send(randomUUID(),activity,'Bearer has.invalid.parts'),404);
});

async function accepted(request:Promise<Response>) {
  const result=await request;
  const body=await result.text();
  assert.equal(result.status,200,body);
  assert.equal(body,'');
}

const fixtureUrl='http://teams-fixture:8054';
const teamUrl='https://smba.trafficmanager.net/emea/';
const fixtureOrigins=new Set(['login.botframework.com','login.microsoftonline.com','smba.trafficmanager.net']);
type ReceivedActivity={
  text:string;
  locale?:string;
  recipient?:{id:string};
  attachments?:{content:{actions:{type:string;title:string}[]}}[];
};

async function teamsFixture(t:TestContext) {
  const f=await issueFixture(t);
  const appId=randomUUID(),tenantId=randomUUID(),clientSecret=randomUUID();
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',{
    provider:'teams',appId,tenantId,clientSecret,name:'Согласование поставок',
  }),201);
  const protocol=f.app.get(ChatTeamsHttp);
  const realRequest=protocol.request.bind(protocol);
  t.mock.method(protocol,'request',(raw:string,options:Parameters<ChatTeamsHttp['request']>[1])=>{
    const url=new URL(raw);
    assert.equal(url.protocol,'https:');
    assert.ok(fixtureOrigins.has(url.hostname));
    return realRequest(fixtureUrl+url.pathname+url.search,options);
  });

  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const key=publicKey.export({format:'jwk'});
  const endorsed=randomUUID(),unendorsed=randomUUID();
  const register=await fetch(fixtureUrl+'/fixture/register',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({appId,tenantId,clientSecret,keys:[
      {...key,kid:endorsed,use:'sig',endorsements:['msteams','directline']},
      {...key,kid:unendorsed,use:'sig',endorsements:['directline']},
    ]}),
  });
  assert.equal(register.status,201);
  const activity={
    id:'1681234567890',type:'message',channelId:'msteams',timestamp:'2025-05-07T08:12:34.123Z',
    serviceUrl:teamUrl,locale:'ru-RU',
    from:{id:'29:AtR3NR29',name:'Валерия Петрова',aadObjectId:randomUUID()},
    recipient:{id:'28:'+appId,name:'Taskcup'},
    conversation:{id:'a:2Di-0T8',conversationType:'personal',tenantId,isGroup:false},
    channelData:{tenant:{id:tenantId}},textFormat:'plain',
  };
  const channel={
    ...activity,channelData:{tenant:{id:tenantId},channel:{id:'19:warehouse@thread.tacv2'}},
    conversation:{id:'19:warehouse@thread.tacv2;messageid=1681234567891',conversationType:'channel',tenantId,isGroup:true},
  };

  function auth(patch:Record<string,unknown>={},kid=endorsed,alg='RS256') {
    const now=Math.floor(Date.now()/1000);
    const header=Buffer.from(JSON.stringify({alg,kid,typ:'JWT'})).toString('base64url');
    const claims=Buffer.from(JSON.stringify({aud:appId,iss:'https://api.botframework.com',nbf:now-10,exp:now+600,
      serviceurl:activity.serviceUrl,...patch})).toString('base64url');
    const packed=header+'.'+claims;
    return 'Bearer '+packed+'.'+sign('RSA-SHA256',Buffer.from(packed),privateKey).toString('base64url');
  }
  function send(body:unknown,authorization=auth()) {
    return fetch(f.base+'/chat/teams/'+id+'/activities',{
      method:'POST',headers:{'content-type':'application/json',authorization},body:JSON.stringify(body),
    });
  }
  async function state() {
    return response<{activities:ReceivedActivity[];memberRequests:number;tokenRequests:number}>(
      await fetch(fixtureUrl+'/fixture/state/'+appId),200);
  }
  return {...f,installationId:id,appId,tenantId,activity,channel,auth,send,state,unendorsed};
}

test('Teams authenticates Bot Connector assertions, deduplicates a retried activity and delivers the proof only to the private conversation',async t=>{
  const f=await teamsFixture(t);
  const link={...f.activity,text:'/taskcup link'};
  const now=Math.floor(Date.now()/1000);
  for (const auth of [f.auth({aud:randomUUID()}),f.auth({iss:'https://sts.windows.net/foreign/'}),
    f.auth({nbf:now+1000}),f.auth({nbf:now-2000,exp:now-1000}),f.auth({serviceurl:'https://smba.trafficmanager.net/amer/'}),
    f.auth({},randomUUID()),f.auth({},undefined,'HS256'),f.auth().slice(0,-8)+'aaaaaaaa',
  ]) await response(await f.send(link,auth),401);
  await response(await f.send(link,f.auth({},f.unendorsed)),403);
  await response(await f.send({...link,conversation:{...link.conversation,tenantId:randomUUID()}}),403);
  await response(await f.send({...link,channelId:'directline'}),400);
  const foreignUrl='https://example.test/';
  await response(await f.send({...link,serviceUrl:foreignUrl},f.auth({serviceurl:foreignUrl})),401);
  const tenantUrl=teamUrl+randomUUID()+'/';
  await response(await f.send({...link,serviceUrl:tenantUrl},f.auth({serviceurl:tenantUrl})),403);
  const groupReply=await f.send({...f.channel,id:'1681234567891',text:'/taskcup link'});
  assert.equal(groupReply.status,200);
  assert.equal(await groupReply.text(),'');
  const admissions=await Promise.all([f.send(link),f.send(link)]);
  for (const result of admissions) {
    assert.equal(result.status,200,await result.text());
  }
  const delivered=await until(async()=>(await f.state()).activities[0],'Teams delivers one private link code');
  assert.equal(delivered.recipient?.id,link.from.id);
  const code=delivered.text.match(/[A-Za-z0-9_-]{32}$/)?.[0];
  assert.ok(code);
  const linked=await response<{provider:string;notifications:boolean}>(await f.request(f.member,'/chat/links','POST',{code}),201);
  assert.equal(linked.provider,'teams');
  assert.equal(linked.notifications,true);
  await response(await f.request(f.outsider,'/chat/links','POST',{code}),404);
  const state=await f.state();
  assert.equal(state.activities.length,1);
  assert.equal(state.tokenRequests,1);
});

test('Teams message extensions create an issue from a message and share the same neutral preview for hidden and missing issues (learn.microsoft.com/create-task-module and link-unfurling)',async t=>{
  const f=await teamsFixture(t);
  assert.equal((await f.send({...f.activity,text:'/taskcup link'})).status,200);
  const delivered=await until(async()=>(await f.state()).activities[0],'Teams link proof for extension tester');
  const code=delivered.text.match(/[A-Za-z0-9_-]{32}$/)?.[0];
  assert.ok(code);
  await response(await f.request(f.member,'/chat/links','POST',{code}),201);
  await response(await f.request(f.member,'/profile','PATCH',{name:'Dewi Pratiwi',language:'id',theme:'dark'}),200);
  const title='Отгрузка в Стара-Загору';
  const description=title+'\nНе совпало количество коробок & маркировка';
  const source={...f.channel,type:'invoke',id:'1681234567892',name:'composeExtension/fetchTask',
    value:{commandId:'taskcupCreate',commandContext:'message',messagePayload:{id:'1681234567893',
      body:{contentType:'html',content:'<p>'+title+'</p><p>Не совпало количество коробок &amp; маркировка</p>'}}}};
  const form=await response<{task:{type:string;value:{title:string;card:{content:{body:{id:string;value?:string}[]}}}}}>(await f.send(source),200);
  assert.equal(form.task.type,'continue');
  assert.equal(form.task.value.title,'Buat tugas Taskcup');
  assert.equal(form.task.value.card.content.body.find(input=>input.id==='title')?.value,title);
  assert.equal(form.task.value.card.content.body.find(input=>input.id==='description')?.value,description);
  const submit={...source,id:'1681234567894',name:'composeExtension/submitAction',value:{commandId:'taskcupCreate',
    commandContext:'message',data:{project:f.main.key.toLowerCase(),title,description}}};
  const result=await response<{task:{type:string;value:string}}>(await f.send(submit),200);
  assert.equal(result.task.type,'message');
  assert.match(result.task.value,/^Diperbarui di Taskcup\./);
  await response(await f.send(submit),200);
  const {rows}=await f.db.pool.query<{id:string;description:string;number:number}>('SELECT id,description,number FROM issues WHERE title=$1',[title]);
  assert.equal(rows.length,1);
  const issue=rows[0]!;
  assert.equal(issue.description,description);
  const level=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
    {name:'Только руководству',principals:['user:'+f.admin.id]}),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level.id,issue.id]);
  const hiddenKey=f.main.key+'-'+issue.number;
  assert.equal((await f.request(f.member,'/issues/'+hiddenKey)).status,404);
  const invoke=(url:string)=>({...source,name:'composeExtension/queryLink',value:{url}});
  const card=(key:string)=>f.send(invoke('http://taskcup.test/browse/'+key+'?authorization=redact-me'));
  const hidden=await response<unknown>(await card(hiddenKey),200);
  const missing=await response<unknown>(await card(f.main.key+'-900'),200);
  const wire=JSON.stringify(hidden);
  assert.ok(!wire.includes(title) && !wire.includes('redact-me'));
  assert.ok(wire.includes('Tautan tugas Taskcup'));
  assert.ok(wire.includes('application/vnd.microsoft.card.adaptive')&&wire.includes('"preview"'));
  assert.deepEqual(JSON.stringify(missing),wire.replaceAll(hiddenKey,f.main.key+'-900'));
  const outside=await response<{composeExtension:{attachments:unknown[]}}>(await f.send(invoke('https://example.test/browse/'+hiddenKey)),200);
  assert.deepEqual(outside.composeExtension.attachments,[]);
  await response(await f.send({...submit,id:'1681234567895',value:{commandId:'taskcupCreate',data:{title:['not text']}}}),400);
});

test('Teams transport verifies every roster page before a notification can be sent',async t=>{
  const f=await teamsFixture(t);
  const provider=f.app.get(ChatTeamsProvider);
  const installation=await f.app.get(ChatDirectory).installation(f.installationId);
  const signal=AbortSignal.timeout(5000);
  const channel={id:randomUUID(),installationId:installation.id,externalId:'19:warehouse@thread.tacv2',externalUser:null,serviceUrl:teamUrl};
  assert.deepEqual(await provider.members(installation,channel,signal),['29:AtR3NR29','29:BtR3NR30']);
  assert.equal(await provider.members(installation,{...channel,externalId:'19:foreign@thread.tacv2'},signal),null);
  assert.deepEqual(await provider.members(installation,{...channel,externalId:'19:groupchat@thread.v2'},signal),['29:AtR3NR29']);
  await assert.rejects(provider.send(installation,{...channel,serviceUrl:'https://example.test/'},
    {text:'Нельзя перенаправить авторизацию',deliveryId:randomUUID()},signal));
  const state=await f.state();
  assert.equal(state.tokenRequests,1);
  assert.equal(state.memberRequests,5);
  assert.deepEqual(state.activities,[]);
});

test('Teams application package contains its launch tab, message actions and valid icon entries with an administrator-only download',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/profile','PATCH',{name:'Lea Schmidt',language:'de',theme:'dark'}),200);
  const appId=randomUUID(),clientSecret=randomUUID();
  const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',{
    provider:'teams',name:'Управление',appId,tenantId:randomUUID(),clientSecret,
  }),201);
  const path='/admin/chat/installations/'+id+'/teams/package';
  await response(await f.request(f.member,path),403);
  const zipped=await f.request(f.admin,path);
  assert.equal(zipped.status,200);
  assert.equal(zipped.headers.get('content-type'),'application/zip');
  assert.match(zipped.headers.get('content-disposition')??'',/^attachment;/);
  const bytes=Buffer.from(await zipped.arrayBuffer());
  const files=new Map<string,Buffer>();
  let offset=0;
  while (bytes.readUInt32LE(offset)===0x04034b50) {
    const size=bytes.readUInt32LE(offset+18),nameLength=bytes.readUInt16LE(offset+26);
    const name=bytes.subarray(offset+30,offset+30+nameLength).toString('ascii');
    const data=bytes.subarray(offset+30+nameLength,offset+30+nameLength+size);
    assert.equal(crc32(data),bytes.readUInt32LE(offset+14));
    files.set(name,data);
    offset+=30+nameLength+size;
  }
  assert.equal(bytes.readUInt32LE(offset),0x02014b50);
  assert.equal(bytes.readUInt32LE(bytes.length-22),0x06054b50);
  assert.deepEqual([...files.keys()],['manifest.json','color.png','outline.png']);
  const body=files.get('manifest.json')!.toString('utf8');
  const manifest=JSON.parse(body) as {id:string;staticTabs:{contentUrl?:string}[];composeExtensions:{commands:{id:string;title:string}[]}[]};
  assert.equal(manifest.id,appId);
  assert.ok(manifest.staticTabs.some(tab=>tab.contentUrl==='http://taskcup.test/api/chat/teams/tab'));
  assert.equal(manifest.composeExtensions[0]?.commands[0]?.id,'taskcupCreate');
  assert.equal(manifest.composeExtensions[0]?.commands[0]?.title,'Vorgang in Taskcup erstellen');
  assert.equal(files.get('color.png')!.readUInt32BE(16),192);
  assert.equal(files.get('outline.png')!.readUInt32BE(16),32);
  assert.ok(!body.includes(clientSecret));
  const tab=await fetch(f.base+'/chat/teams/tab',{headers:{'accept-language':'ru-RU'}});
  assert.equal(tab.status,200);
  assert.equal(tab.headers.get('x-frame-options'),null);
  assert.match(tab.headers.get('content-security-policy')??'',/frame-ancestors https:\/\/teams\.microsoft\.com/);
  assert.match(await tab.text(),/<a href="\/profile\/chat" target="_blank" rel="noopener noreferrer">Привязать аккаунт<\/a>/);
  const rtl=await fetch(f.base+'/chat/teams/tab',{headers:{'accept-language':'eo, fa-AF;q=0.9, en;q=0.5'}});
  assert.equal(rtl.status,200);
  assert.equal(rtl.headers.get('content-language'),'fa');
  assert.match(await rtl.text(),/<html lang="fa" dir="rtl">[\s\S]*پیوند حساب شما/);
});

test('Teams private issue cards submit assignment, workflow transition and comment through Taskcup permissions',async t=>{
  const f=await teamsFixture(t);
  assert.equal((await f.send({...f.activity,text:'/taskcup link'})).status,200);
  const first=await until(async()=>(await f.state()).activities[0],'personal card can link the Teams account');
  const code=first.text.match(/[A-Za-z0-9_-]{32}$/)?.[0];
  assert.ok(code);
  const link=await response<{id:string}>(await f.request(f.member,'/chat/links','POST',{code}),201);
  await response(await f.request(f.member,'/profile','PATCH',{name:'لیلا احمدی',language:'fa',theme:'dark'}),200);
  await response(await f.request(f.member,'/chat/links/'+link.id,'PUT',{notifications:true,securityAlerts:true}),200);
  await f.db.transaction(async tx=>{
    tx.publish({type:'mfa.security.notice',payload:{userId:f.member.id,kind:'password-changed'}});
  });
  const security=await until(async()=>(await f.state()).activities[1],'personal security alert');
  assert.match(security.text,/^Taskcup یک رویداد امنیتی حساب را ثبت کرد\./);
  assert.equal(security.locale,'fa');
  const assigned=await response<{key:string;id:string}>(await f.request(f.admin,f.list,'POST',{
    title:'Проверить накладную на выгрузку',assigneeId:f.member.id,
  }),201);
  const notification=await until(async()=>(await f.state()).activities.find(activity=>activity.text.includes(assigned.key)),
    'personal notification for an issue created by another user');
  assert.match(notification.text,/^کار به‌روز شد /);
  assert.equal(notification.locale,'fa');
  const issue=await response<{key:string;id:string}>(await f.request(f.admin,f.list,'POST',
    {title:'Задержка контейнера в порту'}),201);
  await accepted(f.send({...f.activity,id:'1681234567991',text:'/taskcup view '+issue.key}));
  const attachment=await until(async()=>(await f.state()).activities.find(activity=>activity.text.startsWith(issue.key))?.attachments?.[0],
    'personal issue message contains actionable Adaptive Card');
  assert.deepEqual(attachment.content.actions.map(action=>action.type),['Action.OpenUrl','Action.Submit','Action.ShowCard','Action.ShowCard']);
  assert.equal(attachment.content.actions[1]?.title,'واگذاری به من');
  const change=(id:string,taskcupAction:string,extra={},origin=f.activity)=>f.send({
    ...origin,id,value:{taskcupAction,key:issue.key,...extra},
  });
  await accepted(change('1681234567992','assign'));
  assert.equal((await response<{assigneeId:string}>(await f.request(f.member,'/issues/'+issue.key),200)).assigneeId,f.member.id);
  const transitions=await response<{id:string}[]>(await f.request(f.member,'/issues/'+issue.key+'/transitions'),200);
  assert.ok(transitions.length);
  const statusId=transitions[0]!.id;
  await accepted(change('1681234567993','transition',{status:statusId}));
  assert.equal((await response<{statusId:string}>(await f.request(f.member,'/issues/'+issue.key),200)).statusId,statusId);
  const message='Сверено с накладной, ждём грузчика в четверг.';
  await accepted(change('1681234567994','comment',{body:message}));
  await accepted(change('1681234567994','comment',{body:message}));
  await response(await change('1681234567995','comment',{body:'Чужое обсуждение'},f.channel),403);
  await response(await change('1681234567996','comment',{body:['malformed']}),400);
  // Bot Connector activity IDs are scoped to the conversation.
  const viewer={...f.activity,from:{...f.activity.from,id:'29:ViewerA12'},
    conversation:{...f.activity.conversation,id:'a:viewer-conversation'}};
  await accepted(f.send({...viewer,text:'/taskcup link'}));
  const viewerLink=await until(async()=>(await f.state()).activities.find(item=>item.recipient?.id===viewer.from.id),
    'link command with the same activity ID reaches a second private conversation');
  const viewerCode=viewerLink.text.match(/[A-Za-z0-9_-]{32}$/)?.[0];
  assert.ok(viewerCode);
  await response(await f.request(f.viewer,'/chat/links','POST',{code:viewerCode}),201);
  await accepted(change('1681234567997','comment',{body:'Недостаточно прав'},viewer));
  const comments=await f.db.pool.query<{body:string}>('SELECT body FROM issue_comments WHERE issue_id=$1',[issue.id]);
  assert.deepEqual(comments.rows.map(row=>row.body),[message]);
});

test('Teams inbox accepts a signed command while the Connector is down and the durable reply retries after recovery',async t=>{
  const f=await teamsFixture(t);
  async function phase(name:'pause'|'resume') {
    const result=await fetch(fixtureUrl+'/fixture/'+name+'/'+f.appId,{method:'POST'});
    assert.equal(result.status,200);
  }
  await phase('pause');
  const link={...f.activity,locale:'de-DE',text:'/taskcup link'};
  await accepted(f.send(link));
  const retry=await until(async()=>(await f.db.pool.query<{id:string;attempt_count:number}>(`
    SELECT id,attempt_count FROM chat_deliveries WHERE kind='reply' AND state='retrying'`)).rows[0],
  'Teams reply was persisted and will retry');
  assert.equal(retry.attempt_count,1);
  assert.deepEqual((await f.state()).activities,[]);
  await phase('resume');
  await f.db.pool.query('UPDATE chat_deliveries SET available_at=statement_timestamp() WHERE id=$1',[retry.id]);
  const delivered=await until(async()=>(await f.state()).activities[0],'Teams reply drains when the Connector recovers');
  assert.match(delivered.text.replace(/ [A-Za-z0-9_-]{32}$/,''),/^Geben Sie diesen Code in den Chat-Einstellungen von Taskcup ein:$/);
  assert.equal(delivered.locale,'de');
  await accepted(f.send(link));
  assert.equal((await f.state()).activities.length,1);
});

test('Teams channel enrollment uses the signed mention, channel identity and linked Taskcup project rights',async t=>{
  const f=await teamsFixture(t);
  await accepted(f.send({...f.activity,text:'/taskcup link'}));
  const notice=await until(async()=>(await f.state()).activities[0],'Teams proof for a project administrator');
  const code=notice.text.match(/[A-Za-z0-9_-]{32}$/)?.[0];
  assert.ok(code);
  await response(await f.request(f.admin,'/chat/links','POST',{code}),201);
  const channel={...f.channel,id:'1681234567001',text:'<at>Taskcup</at> /taskcup channel '+f.main.key,
    conversation:{...f.channel.conversation,name:'Журнал склада'},
    entities:[{type:'mention',text:'<at>Taskcup</at>',mentioned:f.channel.recipient}]};
  await accepted(f.send({...channel,id:'1681234567002',entities:[{...channel.entities[0]!,mentioned:{id:'29:not-taskcup'}}]}));
  const path='/projects/'+f.main.id+'/chat/channels';
  assert.deepEqual((await response<{items:unknown[]}>(await f.request(f.admin,path),200)).items,[]);
  await accepted(f.send(channel));
  const enrolled=await response<{items:{id:string;name:string;provider:string}[]}>(await f.request(f.admin,path),200);
  assert.deepEqual(enrolled.items.map(({name,provider})=>({name,provider})),[{name:'Журнал склада',provider:'teams'}]);
  const conversation=await f.app.get(ChatDirectory).conversation(enrolled.items[0]!.id);
  assert.equal(conversation.externalId,'19:warehouse@thread.tacv2');
  assert.equal(conversation.externalUser,null);
  await response(await f.request(f.outsider,path),404);
});

async function enqueueTeamsReply(f:Awaited<ReturnType<typeof teamsFixture>>,text:string,
  externalId=f.channel.channelData.channel.id,sending=false) {
  return f.db.transaction(async tx=>{
    const {rows:[channel]}=await tx.client.query<{id:string}>(`
      INSERT INTO chat_conversations(installation_id,external_id,name,service_url)
      VALUES($1,$2,'Приёмка',$3) ON CONFLICT(installation_id,external_id)
      DO UPDATE SET name=excluded.name RETURNING id`,[f.installationId,externalId,teamUrl]);
    const conversationId=channel!.id;
    const sourceKey=randomUUID();
    await f.app.get(ChatDeliveryQueue).add(tx,{kind:'reply',conversationId,sourceKey},{text});
    if (sending) await tx.client.query(`
      UPDATE chat_deliveries SET state='sending',attempt_count=1,lease=gen_random_uuid(),
        available_at=clock_timestamp()+interval '45 seconds' WHERE source_key=$1`,[sourceKey]);
    const {rows:[row]}=await tx.client.query<{id:string}>('SELECT id FROM chat_deliveries WHERE source_key=$1',[sourceKey]);
    return {id:row!.id,conversationId};
  });
}

async function teamsDelivery(f:Awaited<ReturnType<typeof teamsFixture>>,id:string,state:string) {
  return until(async()=> (await f.db.pool.query<{attempts:number;wait:number}>(`
    SELECT attempt_count AS attempts,extract(epoch from available_at-clock_timestamp())::float AS wait
    FROM chat_deliveries WHERE id=$1 AND state=$2`,[id,state])).rows[0],'Teams delivery '+state);
}

test('Teams honors Retry-After for queued messages in the same conversation (https://learn.microsoft.com/en-us/microsoftteams/platform/bots/build-conversational-capability)',async t=>{
  const f=await teamsFixture(t);
  const limited=await enqueueTeamsReply(f,'Лимит');
  const first=await teamsDelivery(f,limited.id,'retrying');
  t.diagnostic('Teams 429 Retry-After=60; queue wait='+first.wait.toFixed(2)+'s');
  assert.ok(first.wait>=58);
  const behind=await enqueueTeamsReply(f,'Проверка повторной отправки');
  const independent=await enqueueTeamsReply(f,'Другой склад','19:reserve@thread.tacv2');
  const deferred=await teamsDelivery(f,behind.id,'retrying');
  assert.equal(deferred.attempts,0);
  assert.ok(deferred.wait>=55);
  await teamsDelivery(f,independent.id,'sent');
  assert.deepEqual((await f.state()).activities.map(a=>a.text),['Другой склад']);

  await f.db.pool.query(`UPDATE chat_provider_rate_limits SET blocked_until=clock_timestamp()
    WHERE provider='teams' AND scope=$1 AND method='activities'`,[f.installationId+':'+limited.conversationId]);
  await f.db.pool.query('UPDATE chat_deliveries SET available_at=clock_timestamp() WHERE id=$1',[behind.id]);
  await teamsDelivery(f,behind.id,'sent');
  assert.deepEqual((await f.state()).activities.map(a=>a.text),['Другой склад','Проверка повторной отправки']);
});

test('Teams delivery after a lost successful Connector response',async t=>{
  const f=await teamsFixture(t);
  await enqueueTeamsReply(f,'Проверка сетевого сбоя');
  const result=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{id:string;state:string;attempt_count:number}>(
      "SELECT id,state,attempt_count FROM chat_deliveries WHERE state IN ('sent','uncertain')");
    return row;
  },'delivery reaches a terminal state after dropped response',13000);
  assert.deepEqual({state:result.state,attempts:result.attempt_count,accepted:(await f.state()).activities.length},
    {state:'uncertain',attempts:1,accepted:1});
  const journal='/admin/chat/deliveries';
  const retry=journal+'/'+result.id+'/retry';
  await response(await f.request(f.member,journal),403);
  await response(await f.request(f.admin,journal+'/'+randomUUID()+'/retry','POST',{allowDuplicate:true}),404);
  await response(await f.request(f.admin,retry,'POST',{allowDuplicate:'yes'}),400);
  const list=await response<{items:{id:string;state:string}[]}>(await f.request(f.admin,journal),200);
  assert.deepEqual(list.items.map(({id,state})=>({id,state})),[{id:result.id,state:'uncertain'}]);
  await response(await f.request(f.admin,retry,'POST',{allowDuplicate:false}),409);
  const confirmations=await Promise.all([
    f.request(f.admin,retry,'POST',{allowDuplicate:true}),
    f.request(f.admin,retry,'POST',{allowDuplicate:true}),
  ]);
  assert.deepEqual(confirmations.map(reply=>reply.status).sort((a,b)=>a-b),[204,409]);
  await teamsDelivery(f,result.id,'sent');
  assert.equal((await f.state()).activities.length,2);
  await response(await f.request(f.admin,retry,'POST',{allowDuplicate:true}),409);
  assert.equal((await f.db.pool.query(`SELECT id FROM audit_entries
    WHERE action='chat.admin' AND object_id=$1 AND method='POST'`,[result.id])).rowCount,1);
});

test('Teams recovers an expired sending lease as uncertain after the Connector accepted the message',async t=>{
  const f=await teamsFixture(t);
  const text='Подтверждение приёмки поставки';
  const {id,conversationId}=await enqueueTeamsReply(f,text,undefined,true);
  const directory=f.app.get(ChatDirectory);
  const app=await directory.installation(f.installationId);
  const conversation=await directory.conversation(conversationId);
  await f.app.get(ChatTeamsProvider).send(app,conversation,{text,deliveryId:id},AbortSignal.timeout(5000));
  await f.db.pool.query('UPDATE chat_deliveries SET available_at=clock_timestamp() WHERE id=$1',[id]);
  const recovered=await teamsDelivery(f,id,'uncertain');
  assert.equal(recovered.attempts,1);
  assert.deepEqual((await f.state()).activities.map(a=>a.text),[text]);
});
