import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import test from 'node:test';
import {issueFixture,response} from './issues-fixture';
import {subscribe,until,webhookReceiver,withWebhookEnv} from './fixtures/webhooks';

test('chat configuration webhooks expose only opaque IDs to an authorized system or project subscriber',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const receiver=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const project='/projects/'+f.main.id;
  const installationEvent={name:'Уведомления об установке',url:receiver.url,events:['chat.installation.changed']};
  await response(await f.request(f.admin,project+'/webhooks','POST',installationEvent),400);
  await response(await f.request(f.admin,'/admin/webhooks','POST',installationEvent),201);
  await subscribe(f,receiver.url,{events:['chat.subscription.changed']});
  const input={provider:'teams',name:'Рабочая группа',appId:randomUUID(),tenantId:randomUUID(),clientSecret:randomUUID()};
  const installation=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',input),201);
  const {rows:[target]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO chat_conversations(installation_id,external_id,name) VALUES($1,'demo-webhook','Закрытый канал') RETURNING id`,[installation.id]);
  await f.db.pool.query('INSERT INTO chat_project_channels VALUES($1,$2)',[f.main.id,target!.id]);
  const subscription=await response<{id:string}>(await f.request(f.admin,project+'/chat/subscriptions','POST',
    {confirmAudience:true,channelId:target!.id,query:'labels = "конфиденциальный фильтр"',events:['issue.created']}),201);
  const sent=await until(()=>receiver.requests.length===2?receiver.requests.map(r=>r.body):undefined,'both chat configuration events');
  assert.deepEqual(sent.find(r=>r.event==='chat.installation.changed')?.objects,
    [{kind:'chat-installation',id:installation.id,operation:'create'}]);
  assert.deepEqual(sent.find(r=>r.event==='chat.subscription.changed')?.objects,
    [{kind:'chat-subscription',id:subscription.id,projectId:f.main.id,operation:'create'}]);

  const signingSecret='test-signing-'+randomUUID();
  const slack=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',{
    provider:'slack',name:'Склад',appId:'A123WAREHOUSE',clientId:'12345.67890',clientSecret:randomUUID(),signingSecret,
  }),201);
  await f.db.pool.query("UPDATE chat_installations SET tenant_id='T123WAREHOUSE',bot_id='U123WAREHOUSE' WHERE id=$1",[slack.id]);
  const created=await until(()=>receiver.requests[2]?.body,'Slack installation webhook');
  assert.deepEqual(created.objects,[{kind:'chat-installation',id:slack.id,operation:'create'}]);
  const now=Math.floor(Date.now()/1000);
  const body=JSON.stringify({type:'event_callback',api_app_id:'A123WAREHOUSE',team_id:'T123WAREHOUSE',
    event:{type:'tokens_revoked',tokens:{bot:['U123WAREHOUSE']}},event_id:'Ev'+randomUUID().replaceAll('-',''),event_time:now});
  const signature='v0='+createHmac('sha256',signingSecret).update('v0:'+now+':'+body).digest('hex');
  await response(await fetch(f.base+'/chat/slack/'+slack.id+'/events',{method:'POST',body,
    headers:{'content-type':'application/json','x-slack-request-timestamp':String(now),'x-slack-signature':signature},
  }),200);
  const lifecycle=await until(()=>receiver.requests[3]?.body,'Slack disconnect webhook');
  assert.deepEqual(lifecycle.objects,[{kind:'chat-installation',id:slack.id,operation:'disconnect'}]);
});
