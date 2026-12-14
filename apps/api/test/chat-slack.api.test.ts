import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {ChatDeliveryQueue} from '../src/modules/chat/delivery-queue';
import {issueFixture,rejected,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';

const appId='A123ABC456';
const team='T123ABC456';
const user='U123ABC456';
const dm='D123ABC456';
const signingSecret='slack-test-signing-secret';
const connectedToken='xoxb-12345-67890-localSlackBotToken';
const slackFixture='http://slack-fixture:9225';
type Fixture=Awaited<ReturnType<typeof setup>>;
type OpenView={callback_id:string;private_metadata:string;title:{text:string};submit:{text:string};
  blocks:{label:{text:string};element?:{initial_value?:string}}[]};

async function setup(t:TestContext) {
  withWebhookEnv(t,{NODE_ENV:'test',OUTBOUND_ALLOWLIST:'slack-fixture',TASKCUP_SLACK_TEST_API_ROOT:slackFixture});
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',{
    provider:'slack',name:'Склад и доставка',appId,clientId:'12345.67890',clientSecret:'slack-test-oauth-secret',signingSecret,
  }),201);
  const eventPath='/chat/slack/'+id;
  const oauthPath='/admin/chat/installations/'+id+'/slack/oauth';
  const callbackPath=eventPath+'/oauth/callback';
  const oauth=async ()=>{
    const {url}=await response<{url:string}>(await f.request(f.admin,oauthPath,'POST',{}),200);
    const redirect=new URL(url);
    assert.equal(redirect.origin,'https://slack.com');
    assert.equal(redirect.pathname,'/oauth/v2/authorize');
    assert.equal(redirect.searchParams.get('client_id'),'12345.67890');
    assert.equal(redirect.searchParams.get('redirect_uri'),'http://taskcup.test/api'+callbackPath);
    assert.match(redirect.searchParams.get('scope')??'',/links:write/);
    return redirect.searchParams.get('state')!;
  };
  const callback=(state:string,code:string,actor=f.admin)=>fetch(f.base+callbackPath+'?'+new URLSearchParams({state,code}),
    {headers:{cookie:actor.cookie},redirect:'manual'});
  const install=async ()=>{
    const result=await callback(await oauth(),'code-'+randomUUID());
    assert.equal(result.status,303,await result.text());
  };
  const send=(route:string,body:string,media:string,now=Math.floor(Date.now()/1000),secret=signingSecret)=>
    fetch(f.base+eventPath+'/'+route,{method:'POST',headers:{'content-type':media,'x-slack-request-timestamp':String(now),
      'x-slack-signature':'v0='+createHmac('sha256',secret).update('v0:'+now+':').update(body).digest('hex')},body});
  const event=(data:unknown,now?:number,secret?:string)=>send('events',JSON.stringify(data),'application/json',now,secret);
  const slash=(text:string,overrides:Record<string,string>={})=>send('commands',new URLSearchParams({
    token:'unused',team_id:team,team_domain:'logistics',channel_id:dm,channel_name:'directmessage',user_id:user,
    user_name:'anna',command:'/taskcup',text,api_app_id:appId,
    response_url:'https://hooks.slack.com/commands/T123ABC456/123/unused',
    trigger_id:'13345224609.8534564800.'+randomUUID().replaceAll('-',''),...overrides,
  }).toString(),'application/x-www-form-urlencoded');
  const interaction=(data:unknown)=>send('interactions',new URLSearchParams({payload:JSON.stringify(data)}).toString(),'application/x-www-form-urlencoded');
  return {...f,id,eventPath,oauthPath,oauth,callback,install,event,slash,interaction};
}
async function link(f:Fixture,actor=f.member,external={}) {
  const payload=await response<{response_type:string;text:string}>(await f.slash('link',external),200);
  assert.equal(payload.response_type,'ephemeral');
  const code=payload.text.match(/(?:^| )([A-Za-z0-9_-]{32})$/)?.[1];
  assert.ok(code,'expected a 32-character linking code');
  await response(await f.request(actor,'/chat/links','POST',{code}),201);
}
async function observed() {
  return response<{method:string;code?:string;input?:Record<string,unknown>}[]>(await fetch(slackFixture+'/observed'),200);
}

test('Slack verifies raw signed URL challenges and rejects stale, modified and cross-workspace requests (https://docs.slack.dev/authentication/verifying-requests-from-slack/)',async t=>{
  const f=await setup(t);
  const challenge={token:'unused',challenge:'Символы + / =',type:'url_verification'};
  assert.deepEqual(await response(await f.event(challenge),200),{challenge:challenge.challenge});
  await response(await f.event(challenge,Math.floor(Date.now()/1000)-301),401);
  await response(await f.event(challenge,undefined,'wrong-signing-secret'),401);
  await response(await f.event({...challenge,challenge:{invalid:1}}),400);
  await f.install();
  await response(await f.slash('help',{team_id:'TOTHER456'}),404);
  await response(await f.slash('help',{api_app_id:'AOTHER456'}),404);
  await response(await f.slash('help',{channel_id:'not-a-channel'}),400);
});

test('Slack OAuth binds one-time state to the initiating admin session and validates installation identity (https://docs.slack.dev/authentication/installing-with-oauth/)',async t=>{
  const f=await setup(t);
  await response(await f.request(f.member,f.oauthPath,'POST',{}),403);
  const state=await f.oauth();
  const other=await f.user('Второй администратор');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[other.id]);
  await rejected(await f.callback(state,'stolen-state',other),404,'NOT_FOUND');
  assert.ok(!(await observed()).some(x=>x.code==='stolen-state'));
  const accepted=await f.callback(state,'valid-'+randomUUID());
  assert.equal(accepted.status,303);
  await rejected(await f.callback(state,'duplicate-state'),404,'NOT_FOUND');
  assert.ok(!(await observed()).some(x=>x.code==='duplicate-state'));
  await response(await f.callback(await f.oauth(),'wrong-app'),502);
  await response(await f.callback(await f.oauth(),'enterprise'),502);
  await rejected(await f.callback(await f.oauth(),'other-tenant'),404,'NOT_FOUND');
  const listing=await response<{items:unknown[]}>(await f.request(f.admin,'/admin/chat/installations'),200);
  assert.equal(listing.items.length,1);
  assert.ok(!JSON.stringify(listing).includes(connectedToken));
  const failed=await f.callback(await f.oauth(),'service-down');
  await response(failed,502);
  await f.install();
});

test('Slack slash replies are ephemeral, personal linking verifies the bot DM, and repeated actions apply once (https://docs.slack.dev/interactivity/implementing-slash-commands/)',async t=>{
  const f=await setup(t);
  await f.install();
  const otherDm=await response<{text:string}>(await f.slash('link',{channel_id:'D123OTHER4'}),200);
  assert.doesNotMatch(otherDm.text,/\b[A-Za-z0-9_-]{32}\b/);
  await link(f);
  const issue=await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Погрузка товара'}),201);
  const trigger_id='13345224609.8534564800.'+randomUUID().replaceAll('-','');
  const command='comment '+issue.key+' Партия принята на склад';
  const reply=await response<{response_type:string;text:string}>(await f.slash(command,{trigger_id}),200);
  assert.equal(reply.response_type,'ephemeral');
  assert.equal((await response<{response_type:string}>(await f.slash(command,{trigger_id}),200)).response_type,'ephemeral');
  const {rows}=await f.db.pool.query('SELECT body FROM issue_comments WHERE issue_id=$1',[issue.id]);
  assert.deepEqual(rows,[{body:'Партия принята на склад'}]);
  await response(await f.slash('transition '+issue.key+' In Bearbeitung'),200);
  const current=await response<{status:{category:string}}>(await f.request(f.member,'/issues/'+issue.key),200);
  assert.equal(current.status.category,'in_progress');
});

test('Slack message shortcut seeds a modal from the source message and submits as the linked user (https://docs.slack.dev/reference/interaction-payloads/shortcuts-interaction-payload/)',async t=>{
  const f=await setup(t);
  await f.install();
  await response(await f.request(f.admin,'/admin/settings','PATCH',{version:1,language:'id'}),200);
  assert.match((await response<{text:string}>(await f.slash('help'),200)).text,/^Perintah Taskcup:/);
  await link(f);
  await response(await f.request(f.member,'/profile','PATCH',{name:'Lea Schmidt',language:'de',theme:'dark'}),200);
  const trigger_id='13345224609.8534564800.'+randomUUID().replaceAll('-','');
  const command={trigger_id:'13345224609.8534564800.'+randomUUID().replaceAll('-','')};
  assert.match((await response<{text:string}>(await f.slash('help',command),200)).text,/^Taskcup-Befehle:/);
  assert.equal((await response<{text:string}>(await f.slash('help',command),200)).text,'Diese Anfrage wurde bereits empfangen.');
  assert.equal((await response<{text:string}>(await f.slash('view falscher-schlüssel'),200)).text,
    'Prüfen Sie die Befehlsargumente. Beispiele finden Sie unter /taskcup help.');
  const text='Заказ №'+randomUUID()+' требует проверки.\nОтдел доставки';
  await response(await f.interaction({type:'message_action',callback_id:'taskcup_create_issue',trigger_id,
    response_url:'https://hooks.slack.com/app-actions/T0MJR11A4/21974584944/unused',
    team:{id:team,domain:'pandamonium'},channel:{id:'C123ABC456',name:'logistics'},
    user:{id:user,name:'dr_maomao'},message:{type:'message',user:'U0MJRG1AL',ts:'1516229207.000133',text}}),200);
  const opened=(await observed()).find(x=>x.method==='views.open'&&x.input?.trigger_id===trigger_id)?.input?.view as OpenView|undefined;
  assert.ok(opened);
  assert.equal(opened.title.text,'Vorgang erstellen');
  assert.equal(opened.submit.text,'Erstellen');
  assert.equal(opened.blocks[0]?.label.text,'Projektschlüssel');
  assert.equal(opened.blocks[2]?.element?.initial_value,text);
  const submitted={type:'view_submission',team:{id:team},user:{id:user},api_app_id:appId,
    view:{id:'V'+randomUUID().replaceAll('-','').toUpperCase(),callback_id:opened.callback_id,private_metadata:opened.private_metadata,
      state:{values:{project:{value:{type:'plain_text_input',value:f.main.key}},
        title:{value:{type:'plain_text_input',value:'Проверить заказ'}},description:{value:{type:'plain_text_input',value:text}}}}}};
  const invalid=structuredClone(submitted);
  invalid.view.state.values.project.value.value='MISSING';
  assert.equal((await response<{response_action:string}>(await f.interaction(invalid),200)).response_action,'errors');
  const confirmation=await response<{response_action:string;view:{title:{text:string}}}>(await f.interaction(submitted),200);
  assert.equal(confirmation.response_action,'update');
  assert.equal(confirmation.view.title.text,'Vorgang erstellt');
  assert.deepEqual(await response(await f.interaction(submitted),200),{response_action:'clear'});
  const {rows}=await f.db.pool.query('SELECT title,description,author_id FROM issues WHERE project_id=$1',[f.main.id]);
  assert.deepEqual(rows,[{title:'Проверить заказ',description:text,author_id:f.member.id}]);
});

test('Slack unfurl renders private details only in the bot DM and handles composer events without leaking hidden issues (https://docs.slack.dev/reference/events/link_shared/)',async t=>{
  const f=await setup(t);
  await f.install();
  await link(f);
  await response(await f.request(f.member,'/profile','PATCH',{name:'Lea Schmidt',language:'de',theme:'dark'}),200);
  const project='/projects/'+f.main.id;
  const level=await response<{id:string}>(await f.request(f.admin,project+'/permission-levels','POST',
    {name:'Только руководство',principals:['user:'+f.admin.id]}),201);
  const visible=await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Публичный заказ 9271'}),201);
  const hidden=await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Скрытый заказ 9272'}),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level.id,hidden.id]);
  const links=[visible.key,hidden.key].map(key=>({domain:'taskcup.test',url:'http://taskcup.test/browse/'+key}));
  const post=async (channel:string,source:string,message_ts:string)=>{
    const unfurl_id=channel+'.'+randomUUID();
    const payload={token:'unused',type:'event_callback',team_id:team,api_app_id:appId,
      event:{type:'link_shared',channel,is_bot_user_member:true,is_unfurl_refresh:false,user,message_ts,unfurl_id,source,
        links:[...links,{domain:'other.example',url:'https://other.example/browse/'+visible.key}],user_locale:'ru-RU'},
      authorizations:[{team_id:team,user_id:user,is_bot:false,is_enterprise_install:false}],
      event_id:'Ev'+randomUUID().replaceAll('-',''),event_time:Math.floor(Date.now()/1000)};
    await response(await f.event(payload),200);
    await response(await f.event(payload),200);
    return until(async()=>(await observed()).find(x=>x.method==='chat.unfurl'&&x.input?.unfurl_id===unfurl_id),'Slack unfurl delivered');
  };
  const privateResult=JSON.stringify(await post(dm,'conversations_history','123456789.9875'));
  assert.ok(privateResult.includes('Публичный заказ 9271'));
  assert.ok(!privateResult.includes('Скрытый заказ 9272'));
  assert.ok(!privateResult.includes('other.example'));
  const composed=JSON.stringify(await post('COMPOSER','composer',user+'-909b5454-75f8-4ac4-b325-1b40e230bbd8-gryl3kb80b3wm49ihzoo35fyqoq08n2y'));
  assert.ok(composed.includes('In Taskcup öffnen'));
  assert.ok(!composed.includes('Публичный заказ 9271'));
  assert.ok(!composed.includes('Скрытый заказ 9272'));
});

test('Slack unfurl retries project visibility after upstream failure and deduplicates the original event',async t=>{
  const f=await setup(t);
  await f.install();
  await link(f);
  const issue=await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Складская сверка'}),201);
  const unfurl_id='once-unavailable.'+randomUUID();
  const event_id='Ev'+randomUUID().replaceAll('-','');
  const event={type:'event_callback',team_id:team,api_app_id:appId,event_id,event_time:Math.floor(Date.now()/1000),
    event:{type:'link_shared',channel:dm,user,is_bot_user_member:true,message_ts:'123456789.9875',
      unfurl_id,source:'conversations_history',links:[{domain:'taskcup.test',url:'http://taskcup.test/browse/'+issue.key}]}};
  const state=async ()=>{
    const {rows:[row]}=await f.db.pool.query<{state:string;attempts:number}>(
      'SELECT state,attempts FROM chat_slack_unfurls WHERE installation_id=$1 AND event_id=$2',[f.id,event_id]);
    return row;
  };
  await response(await f.event(event),200);
  await until(async()=>(await observed()).find(x=>x.method==='chat.unfurl'&&x.input?.unfurl_id===unfurl_id),'Slack rejected the first attempt');
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  await response(await f.event(event),200);
  await until(async()=>{
    const row=await state();
    if (row?.state==='skipped') return row;
  },'retry stopped after the linked account was disabled',7000);
  assert.deepEqual(await state(),{state:'skipped',attempts:2});
  assert.equal((await observed()).filter(x=>x.method==='chat.unfurl'&&x.input?.unfurl_id===unfurl_id).length,1);
});

test('Slack channel delivery uses the subscription creator and TQL even with unlinked channel members',async t=>{
  const f=await setup(t);
  await f.install();
  await link(f,f.admin);
  await response(await f.request(f.admin,'/profile','PATCH',{name:'Dewi Pratiwi',language:'id',theme:'dark'}),200);
  const path='/projects/'+f.main.id+'/chat';
  const privateChannel='C'+randomUUID().replaceAll('-','').slice(0,20).toUpperCase();
  const rejectedChannel=await response<{text:string}>(await f.slash('channel '+f.main.key,{channel_id:'C123PUBLIC',channel_name:'general'}),200);
  assert.match(rejectedChannel.text,/^Undang Taskcup/);
  assert.deepEqual((await response<{items:unknown[]}>(await f.request(f.admin,path+'/channels'),200)).items,[]);
  await response(await f.slash('channel '+f.main.key,{channel_id:privateChannel,channel_name:'logistics'}),200);
  const {items:[channel]}=await response<{items:{id:string}[]}>(await f.request(f.admin,path+'/channels'),200);
  assert.ok(channel);
  await response(await f.request(f.admin,path+'/subscriptions','POST',
    {confirmAudience:true,channelId:channel.id,query:'project = '+f.main.key,events:['issue.created']}),201);
  const issue=await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Рейс согласован'}),201);
  const delivery=await until(async()=>(await observed()).find(x=>x.method==='chat.postMessage'&&x.input?.channel===privateChannel),
    'Slack channel receives a project issue update',7000);
  assert.equal(delivery.input?.text,'Pembaruan tugas Taskcup '+issue.key);
  assert.equal(delivery.input?.mrkdwn,false);
  assert.equal(delivery.input?.unfurl_links,false);
  assert.equal(delivery.input?.unfurl_media,false);
  assert.match(String(delivery.input?.client_msg_id),/^[\da-f]{8}-[\da-f-]+$/);
});

const uninstall={type:'app_uninstalled'};
const revoke={type:'tokens_revoked',tokens:{bot:['U123BOT456'],oauth:['U123ABC456']}};
for (const [first,second] of [[uninstall,revoke],[revoke,uninstall]] as const) {
  test('Slack lifecycle '+first.type,async t=>{
    const f=await setup(t);
    await f.install();
    const envelope=(event:unknown)=>({type:'event_callback',team_id:team,api_app_id:appId,event,
      event_id:'Ev'+randomUUID().replaceAll('-',''),event_time:Math.floor(Date.now()/1000)});
    const checkState=async (connected:boolean,disabled:boolean)=>{
      const {items:[app]}=await response<{items:{connected:boolean;disabled:boolean}[]}>(
        await f.request(f.admin,'/admin/chat/installations'),200);
      assert.equal(app!.connected,connected);
      assert.equal(app!.disabled,disabled);
    };
    const payload=envelope(first);
    const late=envelope(second);
    await response(await f.event({...payload,team_id:'TOTHER456'}),404);
    await response(await f.event({...payload,event_time:Number.MAX_SAFE_INTEGER}),400);
    await response(await f.event(envelope({type:'tokens_revoked',tokens:{bot:'U123BOT456'}})),400);
    await response(await f.event(envelope({type:'tokens_revoked',tokens:{bot:['U123OTHER'],oauth:['U123BOT456']}})),200);
    await checkState(true,false);

    const queue=f.app.get(ChatDeliveryQueue);
    const {rows:[channel]}=await f.db.pool.query<{id:string}>(`
      INSERT INTO chat_conversations(installation_id,external_id,name) VALUES($1,'C123ABC456','Склад') RETURNING id`,[f.id]);
    const slow='Задержанный ответ '+randomUUID();
    const waiting='Не отправлять '+randomUUID();
    const send=(text:string)=>f.db.transaction(tx=>queue.add(tx,{kind:'reply',conversationId:channel!.id,sourceKey:text},{text}));
    await send(slow);
    await until(async()=>(await observed()).find(r=>r.method==='chat.postMessage'&&r.input?.text===slow),'Slack received the in-flight request');
    await send(waiting);
    await response(await f.event(payload),200);
    await response(await f.event(late),200);
    await response(await f.event(payload),200);
    await checkState(false,true);
    assert.equal((await f.db.pool.query("SELECT 1 FROM integration_secrets WHERE namespace='chat.bot' AND reference=$1",[f.id])).rowCount,0);
    const deliveries=await f.db.pool.query<{id:string;state:string}>('SELECT id,state FROM chat_deliveries ORDER BY source_key');
    assert.deepEqual(deliveries.rows.map(row=>row.state),['cancelled','cancelled']);
    for (const {id} of deliveries.rows) assert.equal(await queue.stored(id),null);
    await response(await f.slash('link'),404);
    await f.install();
    await response(await f.event(payload),200);
    await response(await f.event(late),200);
    await checkState(true,false);
    assert.ok(!(await observed()).some(r=>r.method==='chat.postMessage'&&r.input?.text===waiting));
  });
}
test('Taskcup URL button acknowledges Slack block_actions',async t=>{
  const f=await setup(t);
  await f.install();
  await link(f);
  const issue=await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Инвентаризация'}),201);
  const msg=await response<{blocks:{accessory:{action_id:string;url:string}}[]}>(await f.slash('view '+issue.key),200);
  const button=msg.blocks[0]!.accessory;
  const action={type:'block_actions',team:{id:team},user:{id:user,team_id:team},api_app_id:appId,
    container:{type:'message',message_ts:'1681234567.900001',channel_id:dm,is_ephemeral:true},channel:{id:dm,name:'directmessage'},
    trigger_id:'13345224609.8534564800.test',actions:[{...button,block_id:'abc',type:'button',action_ts:'1681234568.000001'}]};
  const result=await f.interaction(action);
  await response(await f.interaction({...action,team:{id:'TOTHER456'}}),404);
  await response(await f.interaction({...action,actions:[{type:'button',action_id:'other'}]}),400);
  t.diagnostic(JSON.stringify({action:button.action_id,status:result.status}));
  assert.equal(result.status,200);
});
test('Slack pauses same method and workspace across queued messages',async t=>{
  const f=await setup(t);
  await f.install();
  const after='После лимита '+randomUUID();
  const queue=f.app.get(ChatDeliveryQueue);
  async function enqueue(channel:string,text:string) {
    await f.db.transaction(async tx=>{
      const {rows:[dest]}=await tx.client.query<{id:string}>(`
        INSERT INTO chat_conversations(installation_id,external_id,name) VALUES($1,$2,'Приёмка') RETURNING id`,[f.id,channel]);
      await queue.add(tx,{kind:'reply',conversationId:dest!.id,sourceKey:text},{text});
    });
  }
  const limited='Лимит Slack 429';
  await enqueue('C123ABC456',limited);
  async function retryState(key:string) {
    return until(async()=>{
      const {rows:[row]}=await f.db.pool.query<{wait:number;attempts:number}>(`
        SELECT extract(epoch from available_at-clock_timestamp())::float AS wait,attempt_count AS attempts
        FROM chat_deliveries WHERE state='retrying' AND source_key=$1`,[key]);
      return row;
    },'provider rate limit recorded');
  }
  const first=await retryState(limited);
  await enqueue('C123OTHER',after);
  const deferred=await retryState(after);
  await response(await f.slash('link'),200);
  const attempts=(await observed()).filter(r=>r.method==='chat.postMessage'&&r.input?.text===after).length;
  t.diagnostic('first job remaining='+first.wait.toFixed(1)+'s; second postMessage attempts='+attempts);
  assert.ok(first.wait>=58 && deferred.wait>=56);
  assert.equal(deferred.attempts,0);
  assert.equal(attempts,0);
  await f.db.pool.query(`UPDATE chat_provider_rate_limits SET blocked_until=clock_timestamp()
    WHERE provider='slack' AND scope=$1 AND method='chat.postMessage'`,[team]);
  await f.db.pool.query('UPDATE chat_deliveries SET available_at=clock_timestamp() WHERE source_key=$1',[after]);
  await until(async()=>(await observed()).find(r=>r.method==='chat.postMessage'&&r.input?.text===after),'Slack delivered after the pause');
});
