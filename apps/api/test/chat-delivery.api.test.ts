import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import type {ChatProvider,Issue} from "@taskcup/shared";
import {ApiError} from "../src/core";
import {ChatRetention} from '../src/modules/chat/retention';
import {CHAT_TRANSPORTS,type ChatTransport} from "../src/modules/chat/transport";
import {issueFixture,response} from './issues-fixture';
import {until} from './fixtures/webhooks';

test('automation queues one chat delivery transactionally and channel filters route only matching events',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',
    {provider:'teams',name:'Приёмочная команда',appId:randomUUID(),tenantId:randomUUID(),clientSecret:randomUUID()}),201);
  const {rows:[channel]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO chat_conversations(installation_id,external_id,name) VALUES($1,'channel-demo','Поддержка') RETURNING id`,[bot.id]);
  await f.db.pool.query('INSERT INTO chat_project_channels VALUES($1,$2)',[f.main.id,channel!.id]);
  const project='/projects/'+f.main.id;
  const destination={confirmAudience:true,channelId:channel!.id,events:['issue.created']};
  await response(await f.request(f.admin,project+'/chat/subscriptions','POST',{...destination,query:'status >>> OPEN'}),400);
  await response(await f.request(f.admin,project+'/chat/subscriptions','POST',{
    channelId:channel!.id,events:['issue.created'],query:'',
  }),400);
  const subscription=await response<{id:string}>(await f.request(f.admin,project+'/chat/subscriptions','POST',
    {...destination,query:'labels = "эскалация"'}),201);
  await response(await f.request(f.admin,project+'/automation/rules','POST',{
    name:'Сообщение в поддержку',trigger:{kind:'events',events:['issue.created']},
    steps:[{kind:'extension',name:'chat.send',config:{channelId:channel!.id,message:'Проверьте очередь поддержки'}}],
  }),201);
  await response(await f.request(f.member,f.list,'POST',{title:'Ошибка при оформлении заявки',labels:['эскалация']}),201);
  await response(await f.request(f.member,f.list,'POST',{title:'Плановая работа'}),201);
  await until(async()=>{
    const {rows}=await f.db.pool.query<{status:string}>(
      'SELECT status FROM automation_runs WHERE project_id=$1',[f.main.id]);
    if (rows.length<2 || rows.some(row=>row.status==='queued')) return;
    assert.deepEqual(rows.map(({status})=>status),['success','success']);
    return true;
  },'both automation actions finish successfully');
  await until(async()=>{
    const {rows}=await f.db.pool.query<{kind:string;subscription_id:string|null}>(
      'SELECT kind,subscription_id FROM chat_deliveries WHERE conversation_id=$1 ORDER BY kind',[channel!.id]);
    if (rows.length<3) return;
    assert.deepEqual(rows,[
      {kind:'automation',subscription_id:null},{kind:'automation',subscription_id:null},
      {kind:'channel',subscription_id:subscription.id},
    ]);
    return true;
  },'matching channel event and both automation actions',4500);
});

test('security alerts and notification events use the verified personal link and honor opt-in at enqueue',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',
    {provider:'teams',name:'Личные уведомления',appId:randomUUID(),tenantId:randomUUID(),clientSecret:randomUUID()}),201);
  const {rows:[account]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO chat_conversations(installation_id,external_id,external_user,name)
    VALUES($1,'personal-demo','provider-member','Личный чат') RETURNING id`,[bot.id]);
  const {rows:[link]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO chat_links(installation_id,conversation_id,external_user,user_id,security_alerts)
    VALUES($1,$2,'provider-member',$3,true) RETURNING id`,[bot.id,account!.id,f.member.id]);
  const notice=()=>f.db.transaction(async tx=>{
    tx.publish({type:'mfa.security.notice',payload:{userId:f.member.id,kind:'password-changed'}});
  });
  const assigned=await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Проверка заказа от клиента',assigneeId:f.member.id,
  }),201);
  await until(async()=> (await f.db.pool.query(
    "SELECT id FROM chat_deliveries WHERE link_id=$1 AND kind='personal' AND issue_id=$2",[link!.id,assigned.id])).rowCount===1||undefined,
  'issue notification goes to the assigned linked person');
  await notice();
  assert.equal((await f.db.pool.query("SELECT consumer FROM outbox_consumers WHERE consumer='chat.enqueue'")).rowCount,1);
  await until(async()=> (await f.db.pool.query(
    "SELECT id FROM chat_deliveries WHERE link_id=$1 AND kind='security'",[link!.id])).rowCount===1||undefined,'personal security alert');
  await response(await f.request(f.member,'/chat/links/'+link!.id,'PUT',{notifications:false,securityAlerts:false}),200);
  await notice();
  await f.db.transaction(async tx=>{
    tx.publish({type:'mfa.security.notice',payload:{userId:f.admin.id,kind:'password-changed'}});
  });
  assert.equal((await f.db.pool.query("SELECT id FROM chat_deliveries WHERE kind='security'")).rowCount,1);
});

test('delivery renews expired leases and rechecks issue and recipient access after provider failure',async t=>{
  const f=await issueFixture(t);
  const transports=f.app.get<Partial<Record<ChatProvider,ChatTransport>>>(CHAT_TRANSPORTS);
  let outage=true;
  let members=['member-extern','admin-extern'];
  const calls:{id:string;destination:string;text:string}[]=[];
  transports.teams={
    members:async()=>members,
    send:async(_app,conversation,message)=>{
      calls.push({id:message.deliveryId,destination:conversation.externalId,text:message.text});
      if (outage) throw new ApiError(503,'FIXTURE_UNAVAILABLE','Local provider unavailable');
    },
  };
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',{
    provider:'teams',name:'Дежурная команда',appId:randomUUID(),tenantId:randomUUID(),clientSecret:randomUUID(),
  }),201);
  for (const [person,external] of [[f.member,'member-extern'],[f.admin,'admin-extern']] as const) {
    const {rows:[direct]}=await f.db.pool.query<{id:string}>(`
      INSERT INTO chat_conversations(installation_id,external_id,external_user,name)
      VALUES($1,$2,$3,'Приватно') RETURNING id`,[bot.id,external+'-dm',external]);
    await f.db.pool.query(`INSERT INTO chat_links(installation_id,conversation_id,external_user,user_id,notifications,security_alerts)
      VALUES($1,$2,$3,$4,false,true)`,[bot.id,direct!.id,external,person.id]);
  }
  const {rows:[channel]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO chat_conversations(installation_id,external_id,name)
    VALUES($1,'team-extern','Внутренние инциденты') RETURNING id`,[bot.id]);
  await f.db.pool.query('INSERT INTO chat_project_channels VALUES($1,$2)',[f.main.id,channel!.id]);
  const subscriptions='/projects/'+f.main.id+'/chat/subscriptions';
  const subscription={channelId:channel!.id,events:['issue.created'],query:''};
  await f.db.pool.query("UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2",[f.main.id,f.member.id]);
  const {id:subscriptionId}=await response<{id:string}>(await f.request(f.member,subscriptions,'POST',{
    ...subscription,confirmAudience:true,
  }),201);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Частный отчёт о сбое'}),201);
  async function job(check:string,of:string,value:string) {
    return until(async()=>{
      const {rows:[row]}=await f.db.pool.query<{id:string;attempt_count:number}>(`
        SELECT id,attempt_count FROM chat_deliveries
        WHERE ($1='issue' AND issue_id=$2 OR $1='person' AND owner_id=$2 AND kind='security') AND state=$3`,[of,value,check]);
      return row;
    },'delivery '+of+' '+check);
  }
  const queued=await job('retrying','issue',issue.id);
  assert.equal(queued.attempt_count,1);
  assert.deepEqual(calls.map(call=>call.destination),['team-extern']);
  const level=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Только руководство',principals:['user:'+f.admin.id,'user:'+f.member.id],
  }),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[issue.id,level.id]);
  outage=false;
  await f.db.pool.query("UPDATE chat_deliveries SET available_at=clock_timestamp() WHERE id=$1",[queued.id]);
  await job('skipped','issue',issue.id);
  assert.equal(calls.length,1);

  const good=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Доступно обеим связкам'}),201);
  const delivered=await job('sent','issue',good.id);
  assert.equal(calls.at(-1)?.id,delivered.id);
  assert.ok(!calls.at(-1)?.text.includes('Доступно обеим связкам'));
  members=[...members,'unknown-outsider'];
  const mixed=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Чужой участник канала'}),201);
  await job('sent','issue',mixed.id);
  assert.equal(calls.length,3);
  members=Array.from({length:201},(_,i)=>'member-'+i);
  const crowded=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Большой канал склада'}),201);
  await job('sent','issue',crowded.id);
  assert.equal(calls.length,4);

  await response(await f.request(f.admin,subscriptions+'/'+subscriptionId,'PUT',subscription),200);
  outage=true;
  const rights=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Проверка прав создателя подписки'}),201);
  const pending=await job('retrying','issue',rights.id);
  await f.db.pool.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",[f.main.id,f.member.id]);
  outage=false;
  await f.db.pool.query("UPDATE chat_deliveries SET available_at=clock_timestamp() WHERE id=$1",[pending.id]);
  await job('skipped','issue',rights.id);
  assert.equal(calls.filter(call=>call.id===pending.id).length,1);

  outage=true;
  for (const userId of [f.member.id,f.admin.id]) {
    await f.db.transaction(async tx=>{
      tx.publish({type:'mfa.security.notice',payload:{userId,kind:'password-changed'}});
    });
  }
  const revoked=await job('retrying','person',f.member.id);
  const stalled=await job('retrying','person',f.admin.id);
  await f.db.pool.query("UPDATE users SET active=false WHERE id=$1",[f.member.id]);
  outage=false;
  await f.db.pool.query(`UPDATE chat_deliveries SET
    state='running',lease=gen_random_uuid(),available_at=clock_timestamp()-interval '1 second'
    WHERE id=ANY($1::uuid[])`,[[revoked.id,stalled.id]]);
  await job('skipped','person',f.member.id);
  const recovered=await job('sent','person',f.admin.id);
  assert.equal(recovered.id,stalled.id);
  assert.equal(recovered.attempt_count,2);
  assert.equal(calls.filter(call=>call.id===revoked.id).length,1);
  assert.equal(calls.filter(call=>call.id===stalled.id).length,2);
});

test('expired command receipts schedule the next retention batch',async t=>{
  const f=await issueFixture(t);
  const {rows:[installation]}=await f.db.pool.query("INSERT INTO chat_installations(provider,name,app_id,tenant_id) VALUES('teams','Дежурная смена',$1,$2) RETURNING id",[randomUUID(),randomUUID()]);
  await f.db.pool.query("INSERT INTO chat_inbound_receipts(installation_id,delivery_id,received_at) SELECT $1,'cmd-'||n,now()-interval '8 days' FROM generate_series(1,2300) n",[installation.id]);
  const retention=f.app.get(ChatRetention);
  await f.db.pool.query("INSERT INTO chat_inbound_receipts(installation_id,delivery_id) VALUES($1,'fresh-cmd')",[installation!.id]);
  const result=await retention.purge();
  const {rows:[{n}]}=await f.db.pool.query("SELECT count(*)::int AS n FROM chat_inbound_receipts");
  t.diagnostic(JSON.stringify({insertedExpired:2300,remainingExpired:n-1,returnedToScheduler:result,nextDelayMs:result===1000?0:3600000}));
  assert.equal(result,1000);
  assert.equal(n,1301);
  assert.equal(await retention.purge(),1000);
  assert.equal(await retention.purge(),300);
  assert.deepEqual((await f.db.pool.query('SELECT delivery_id FROM chat_inbound_receipts')).rows,[{delivery_id:'fresh-cmd'}]);
});

test('comment channel notifications exclude restricted comments and recheck public events after a retry',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const transports=f.app.get<Partial<Record<ChatProvider,ChatTransport>>>(CHAT_TRANSPORTS);
  let outage=true;
  const delivered:string[]=[];
  transports.teams={
    members:async()=>[],
    send:async(_app,conversation,_message,_signal,admit)=>{
      await admit?.();
      if (outage) throw new ApiError(503,'FIXTURE_UNAVAILABLE','Local provider unavailable');
      delivered.push(conversation.externalId);
    },
  };
  const bot=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',{
    provider:'teams',name:'Поддержка перевозок',tenantId:randomUUID(),appId:randomUUID(),clientSecret:randomUUID(),
  }),201);
  const {rows:[channel]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO chat_conversations(installation_id,external_id,name) VALUES($1,'shipment-ops','Общая поддержка') RETURNING id`,[bot.id]);
  await f.db.pool.query('INSERT INTO chat_project_channels VALUES($1,$2)',[f.main.id,channel!.id]);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/chat/subscriptions','POST',{
    channelId:channel!.id,events:['issue.commented'],query:'',confirmAudience:true,
  }),201);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Перенос заявок по перевозкам'}),201);
  const path='/issues/'+issue.key+'/comments';
  const restrict={type:'role',id:'admin'};
  const add=(body:string,visibility?:unknown)=>f.request(f.admin,path,'POST',{body,visibility}).then(res=>response<{id:string}>(res,201));
  const restricted=await add('Закрытые цены по новому договору.',restrict);
  const queued=await add('Общий график выгрузки.');
  const job=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{id:string}>(`SELECT d.id FROM chat_deliveries d JOIN outbox_events e
      ON split_part(d.source_key,':',1)=e.id::text
      WHERE e.payload->>'commentId'=$1 AND d.state='retrying'`,[queued.id]);
    return row;
  },'Public comment enters the provider retry queue');
  assert.equal((await f.db.pool.query(`SELECT FROM chat_deliveries d JOIN outbox_events e
    ON split_part(d.source_key,':',1)=e.id::text WHERE e.payload->>'commentId'=$1`,[restricted.id])).rowCount,0);
  await response(await f.request(f.admin,path+'/'+queued.id,'PATCH',{
    body:'Новый график до официального согласования.',visibility:restrict,version:1,
  }),200);
  outage=false;
  await f.db.pool.query('UPDATE chat_deliveries SET available_at=clock_timestamp() WHERE id=$1',[job.id]);
  await until(async()=> (await f.db.pool.query(
    "SELECT FROM chat_deliveries WHERE id=$1 AND state='skipped'",[job.id])).rowCount===1 || undefined,
  'The newly restricted comment must not reach an unverified channel');
  assert.deepEqual(delivered,[]);
  await add('Всем сотрудникам расписание доступно в Taskcup.');
  await until(async()=>delivered.length===1 || undefined,'Public comment must reach the channel');
  assert.deepEqual(delivered,['shipment-ops']);
});
