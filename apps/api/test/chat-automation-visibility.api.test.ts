import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {ChatProvider,Issue} from '@taskcup/shared';
import {ChatDeliveryQueue} from '../src/modules/chat/delivery-queue';
import {CHAT_TRANSPORTS,type ChatTransport} from '../src/modules/chat/transport';
import {until} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

test('chat.send deliveries need the rule owner, the rule actor and the channel at delivery time',async t=>{
  const f=await issueFixture(t);
  const sent:string[]=[];
  const transports=f.app.get<Partial<Record<ChatProvider,ChatTransport>>>(CHAT_TRANSPORTS);
  transports.teams={members:async()=>['owner-extern'],send:async(_app,_conversation,message)=>{sent.push(message.deliveryId);}};
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2",[f.main.id,f.member.id]);
  const bot=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',{
    provider:'teams',name:'Сменная диспетчерская',appId:randomUUID(),tenantId:randomUUID(),clientSecret:randomUUID(),
  }),201);
  const {rows:[direct]}=await f.db.pool.query<{id:string}>(`INSERT INTO chat_conversations(installation_id,external_id,external_user,name)
    VALUES($1,'owner-dm','owner-extern','Личный канал владельца') RETURNING id`,[bot.id]);
  await f.db.pool.query(`INSERT INTO chat_links(installation_id,conversation_id,external_user,user_id,notifications,security_alerts)
    VALUES($1,$2,'owner-extern',$3,false,false)`,[bot.id,direct!.id,f.member.id]);
  const channels:Record<'open'|'closed',string>={open:'',closed:''};
  for (const name of ['open','closed'] as const) {
    const {rows:[channel]}=await f.db.pool.query<{id:string}>(`INSERT INTO chat_conversations(installation_id,external_id,name)
      VALUES($1,$2,$3) RETURNING id`,[bot.id,'channel-'+name,'Канал '+name]);
    await f.db.pool.query('INSERT INTO chat_project_channels VALUES($1,$2)',[f.main.id,channel!.id]);
    channels[name]=channel!.id;
  }
  const rule=await response<{id:string;version:number}>(await f.request(f.member,'/projects/'+f.main.id+'/automation/rules','POST',{
    name:'Оповещение диспетчерской',trigger:{kind:'manual',inputs:[]},enabled:true,notifyOnError:false,
    steps:[{kind:'extension',name:'chat.send',config:{channelId:channels.open,message:'Проверьте рейс'}}],
  }),201);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Рейс с пересменкой'}),201);
  const queue=f.app.get(ChatDeliveryQueue);
  const owners={visible:f.member,withoutChat:f.viewer};
  const actors={visible:f.viewer,hidden:f.outsider};
  const cases:{owner:keyof typeof owners;actor:keyof typeof actors;channel:'open'|'closed';id?:string}[]=[];
  for (const owner of ['visible','withoutChat'] as const)
    for (const actor of ['visible','hidden'] as const)
      for (const channel of ['open','closed'] as const) cases.push({owner,actor,channel});
  await f.db.transaction(async tx=>{
    for (const item of cases) await queue.add(tx,{
      kind:'automation',sourceKey:'matrix:'+randomUUID(),conversationId:channels[item.channel],projectId:f.main.id,
      ownerId:owners[item.owner].id,actorId:actors[item.actor].id,ruleId:rule.id,ruleVersion:rule.version,issueId:issue.id,
    },{text:'Проверьте рейс'});
  });
  const {rows}=await f.db.pool.query<{id:string;conversation_id:string;owner_id:string;actor_id:string}>(
    "SELECT id,conversation_id,owner_id,actor_id FROM chat_deliveries WHERE kind='automation' AND issue_id=$1",[issue.id]);
  for (const item of cases) item.id=rows.find(row=>row.conversation_id===channels[item.channel] &&
    row.owner_id===owners[item.owner].id && row.actor_id===actors[item.actor].id)!.id;
  await f.db.pool.query('DELETE FROM chat_project_channels WHERE project_id=$1 AND conversation_id=$2',[f.main.id,channels.closed]);
  await f.db.pool.query("UPDATE chat_deliveries SET available_at=clock_timestamp() WHERE kind='automation' AND issue_id=$1",[issue.id]);
  const states=await until(async()=>{
    const {rows:current}=await f.db.pool.query<{id:string;state:string}>(
      "SELECT id,state FROM chat_deliveries WHERE kind='automation' AND issue_id=$1",[issue.id]);
    if (current.some(row=>!['sent','skipped','failed'].includes(row.state))) return;
    return new Map(current.map(row=>[row.id,row.state]));
  },'every matrix delivery settles',8000);
  for (const item of cases) {
    const expected=item.owner==='visible' && item.actor==='visible' && item.channel==='open' ? 'sent' : 'skipped';
    assert.equal(states.get(item.id!),expected,JSON.stringify(item));
  }
  assert.deepEqual(sent,cases.filter(item=>item.owner==='visible' && item.actor==='visible' && item.channel==='open').map(item=>item.id));
});
