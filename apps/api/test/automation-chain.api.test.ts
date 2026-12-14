import assert from 'node:assert/strict';
import test from 'node:test';
import type {AutomationRule,DeliveredEvent,IssueComment} from '@taskcup/shared';
import {AutomationEvents} from '../src/modules/automation/triggers';
import {AutomationWorker} from '../src/modules/automation/worker';
import {issueFixture,response} from './issues-fixture';

test('A → B → A executes only opted-in rules and writes one terminal journal entry at depth ten',async t=>{
  const f=await issueFixture(t);
  const events=f.app.get(AutomationEvents),worker=f.app.get(AutomationWorker);
  events.onModuleDestroy();
  await worker.onModuleDestroy();
  const issue=await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Доставка'}),201);
  const path='/projects/'+f.main.id+'/automation/rules';
  const a={name:'А · Подтвердить',trigger:{kind:'events',events:['issue.commented']},steps:[{kind:'edit',fields:{title:'Шаг {{issue.summary}}'}}]};
  const b={name:'Б · Запросить',trigger:{kind:'events',events:['issue.updated']},steps:[{kind:'comment',body:'Проверить'}]};
  const ruleA=await response<AutomationRule>(await f.request(f.admin,path,'POST',{...a,allowRuleTrigger:true}),201);
  const ruleB=await response<AutomationRule>(await f.request(f.admin,path,'POST',{...b,allowRuleTrigger:true}),201);
  const excluded=await response<AutomationRule>(await f.request(f.admin,path,'POST',{...b,name:'Только действия пользователя'}),201);
  await response(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:'Начать проверку'}),201);
  let event=(await f.db.pool.query<DeliveredEvent>("SELECT id,type,payload FROM outbox_events WHERE type='issue.commented' AND payload->>'issueId'=$1",[issue.id])).rows[0]!;
  for (let depth=1;depth<=11;depth++) {
    await events.enqueue(event);
    await events.enqueue(event);
    const rule=depth%2===1?ruleA:ruleB;
    const {rows}=await f.db.pool.query<{id:string;status:string;code:string}>('SELECT id,status,code FROM automation_runs WHERE rule_id=$1 AND source=$2',[rule.id,'event:'+event.id]);
    assert.equal(rows.length,1,'journal entry at chain depth '+depth);
    if (depth===11) {
      assert.deepEqual([rows[0]!.status,rows[0]!.code],['limited','AUTOMATION_CHAIN_LIMIT']);
      assert.equal(await worker.tick(),false);
      break;
    }
    assert.equal(await worker.tick(),true);
    event=(await f.db.pool.query<DeliveredEvent>(`SELECT e.id,e.type,e.payload FROM outbox_events e JOIN automation_runs r
      ON r.writer_xid=e.writer_xid WHERE r.id=$1 AND e.type=$2`,[rows[0]!.id,depth%2===1?'issue.updated':'issue.commented'])).rows[0]!;
    assert.ok(event);
  }
  assert.equal((await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[excluded.id])).rowCount,0);
});

test('template expressions read the authorized comment body, author and dates after creation and edits',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker),events=f.app.get(AutomationEvents);
  events.onModuleDestroy();
  await worker.onModuleDestroy();
  const issue=await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Переписка с водителем'}),201);
  const rule=await response<AutomationRule>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',{name:'Последний комментарий',
    trigger:{kind:'events',events:['issue.commented','issue.comment.edited']},steps:[{kind:'edit',fields:{
      title:'{{comment.body}} / {{comment.author.displayName}} / {{comment.created}} / {{comment.updated}}'}}]}),201);
  const path='/issues/'+issue.key+'/comments';
  const original=await response<IssueComment>(await f.request(f.member,path,'POST',{body:'До вечера'}),201);
  for(const edited of [false,true]) {
    const comment=edited?await response<IssueComment>(await f.request(f.member,path+'/'+original.id,'PATCH',{
      body:'Уже на складе',version:original.version,
    }),200):original;
    const {rows:[event]}=await f.db.pool.query<DeliveredEvent>('SELECT id,type,payload FROM outbox_events WHERE type=$1 AND payload->>\'commentId\'=$2',
      [edited?'issue.comment.edited':'issue.commented',comment.id]);
    await events.enqueue(event!);
    const {rows:[queued]}=await f.db.pool.query('SELECT context FROM automation_runs WHERE rule_id=$1 AND source=$2',[rule.id,'event:'+event!.id]);
    assert.ok(queued);
    assert.equal(queued.context.commentId,comment.id);
    assert.equal(JSON.stringify(queued.context).includes(comment.body),false);
    await worker.tick();
    const {rows:[item]}=await f.db.pool.query<{title:string}>('SELECT title FROM issues WHERE id=$1',[issue.id]);
    assert.equal(item!.title,[comment.body,comment.author.name,comment.createdAt,comment.editedAt??comment.createdAt].join(' / '));
  }
});

test('event triggers require a common visible related issue and recheck a queued comment before acting',async t=>{
  const f=await issueFixture(t);
  const events=f.app.get(AutomationEvents),worker=f.app.get(AutomationWorker);
  events.onModuleDestroy();
  await worker.onModuleDestroy();
  const path='/projects/'+f.main.id+'/automation/rules';
  const input={name:'Проверка заказа',ownerId:f.member.id,trigger:{kind:'events',events:['issue.commented','issue.link.added']},
    steps:[{kind:'comment',body:'Отмечено'}]};
  const rule=await response<AutomationRule>(await f.request(f.admin,path,'POST',input),201);
  const items=[];
  for (const title of ['Заказ','Счёт','Договор']) {
    items.push(await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title}),201));
  }
  const [order,invoice,contract]=items;
  async function level(role:string) {
    const {rows:[row]}=await f.db.pool.query<{id:string}>('INSERT INTO permission_levels(project_id,name,principals) VALUES($1,$2,$3) RETURNING id',
      [f.main.id,role,['role:'+role]]);
    return row!.id;
  }
  const members=await level('member'),admins=await level('admin');
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[invoice!.id,members]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[contract!.id,admins]);
  await f.db.transaction(async tx=>{tx.publish({type:'issue.link.added',payload:{projectId:f.main.id,issueId:order!.id,
    actorId:f.admin.id,relatedIssueIds:[invoice!.id,contract!.id]}});});
  const {rows:[link]}=await f.db.pool.query<DeliveredEvent>("SELECT id,type,payload FROM outbox_events WHERE type='issue.link.added' AND payload->>'issueId'=$1",[order!.id]);
  await events.enqueue(link!);
  const runCount=async()=>Number((await f.db.pool.query('SELECT count(*) FROM automation_runs WHERE rule_id=$1',[rule.id])).rows[0].count);
  assert.equal(await runCount(),0,'actor and owner can see different endpoints');
  await f.db.pool.query('UPDATE issues SET security_level_id=NULL WHERE id=$1',[invoice!.id]);
  await events.enqueue(link!);
  assert.equal(await runCount(),1);
  await worker.tick();
  const comment=await response<IssueComment>(await f.request(f.admin,'/issues/'+order!.key+'/comments','POST',{body:'Принято в работу'}),201);
  const {rows:[created]}=await f.db.pool.query<DeliveredEvent>("SELECT id,type,payload FROM outbox_events WHERE type='issue.commented' AND payload->>'commentId'=$1",[comment.id]);
  await events.enqueue(created!);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[order!.id,admins]);
  await worker.tick();
  assert.deepEqual((await f.db.pool.query('SELECT status,code FROM automation_runs WHERE rule_id=$1 AND source=$2',
    [rule.id,'event:'+created!.id])).rows,[{status:'skipped',code:'SOURCE_UNAVAILABLE'}]);
});
