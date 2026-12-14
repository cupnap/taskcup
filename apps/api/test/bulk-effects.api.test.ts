import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {DeliveredEvent, Issue, IssueOptions} from '@taskcup/shared';
import {AutomationEvents} from '../src/modules/automation/triggers';
import {AutomationWorker} from '../src/modules/automation/worker';
import {ChatDelivery} from '../src/modules/chat/delivery';
import {ChatEnqueue} from '../src/modules/chat/enqueue';
import {until} from './fixtures/webhooks';
import {issueFixture, response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function completion(f:Fixture, operation:unknown, issues:string[], notify:boolean) {
  const task = await response<{id:string}>(await f.request(f.admin,'/bulk/tasks','POST',{
    selection:{issues},operation,notify,
  }),202);
  return until(async () => {
    const {rows:[event]} = await f.db.pool.query<Extract<DeliveredEvent,{type:'bulk.completed'}>>(
      "SELECT id,type,payload FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1",[task.id],
    );
    return event;
  },'committed bulk event');
}

test('bulk preserves status history for automation and does not re-enroll completed items on replay',async t => {
  const f = await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const created = await Promise.all(['Согласовать условия поставки','Проверить параметры возврата'].map(async title =>
    response<Issue>(await f.request(f.admin,f.list,'POST',{title}),201)));
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const previous = created[0]!.statusId;
  const previousStatus = options.statuses.find(({id}) => id===previous)!;
  const nextStatus = options.statuses.find(({id}) => id!==previous)!;
  const next = nextStatus.id;
  const prefix='/projects/'+f.main.id+'/automation/rules';
  const add = async (name:string, trigger:unknown) => (await response<{id:string}>(await f.request(f.admin,prefix,'POST',{
    name,trigger,steps:[{kind:'condition',condition:{kind:'field',field:'title',operator:'empty',value:''}}],
  }),201)).id;
  const transition = await add('Отслеживать согласование',{kind:'events',events:['issue.transitioned'],from:previous,to:next});
  const reverse = await add('Отслеживать откат',{kind:'events',events:['issue.transitioned'],from:next,to:previous});
  const aggregate = await add('Проверить пакет',{kind:'events',events:['bulk.completed']});
  const event = await completion(f,{kind:'transition',statusId:next},created.map(({id})=>id),false);
  const service = f.app.get(AutomationEvents);
  await service.enqueue(event);
  await service.enqueue(event);
  const {rows} = await f.db.pool.query<{rule_id:string;issue_id:string|null;context:Record<string,unknown>}>(
    'SELECT rule_id,issue_id,context FROM automation_runs WHERE rule_id=ANY($1)',[[transition,reverse,aggregate]],
  );
  assert.deepEqual(rows.filter(row=>row.rule_id===transition).map(row=>row.issue_id).sort(),created.map(({id})=>id).sort());
  assert.equal(rows.filter(row=>row.rule_id===aggregate && row.issue_id===null).length,1);
  assert.equal(rows.filter(row=>row.rule_id===reverse).length,0);
  await f.db.transaction(async ({client}) => {
    const actor={id:f.admin.id,sysadmin:false,sessionId:''};
    for (const row of rows.filter(candidate=>candidate.rule_id===transition)) {
      const view = await service.context(actor,row.issue_id,row.context,f.admin.id,client);
      const changelog = view?.changelog as Record<string,{from:string;to:string}>|undefined;
      assert.deepEqual(changelog?.statusId,{from:previousStatus.name,to:nextStatus.name});
    }
  });
  await f.db.pool.query(`WITH clearance AS (
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Складская служба',ARRAY['user:'||$2]) RETURNING id)
    UPDATE issues SET security_level_id=(SELECT id FROM clearance) WHERE id=ANY($3::uuid[])`,
  [f.main.id,f.outsider.id,created.map(({id})=>id)]);
  await f.db.transaction(async ({client}) => {
    const actor={id:f.admin.id,sysadmin:false,sessionId:''};
    for (const row of rows) assert.equal(await service.context(actor,row.issue_id,row.context,f.admin.id,client),null);
  });
});

test('bulk delete records a parent once while the existing worker detaches its surviving children',async t => {
  const f = await issueFixture(t);
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const parent = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Обновить договор перевозки',typeId:options.types.find(type=>type.epic)!.id,
  }),201);
  const child = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Согласовать график с диспетчером',parentId:parent.id,
  }),201);
  const event = await completion(f,{kind:'delete'},[parent.id],true);
  const captured = await f.db.pool.query(`
    SELECT 1 FROM bulk_task_items i CROSS JOIN LATERAL jsonb_array_elements(i.events) e(value)
    WHERE i.task_id=$1 AND e.value->>'type'='issue.deleted' AND e.value->'payload'->>'issueId'=$2`,
  [event.payload.taskId,parent.id]);
  assert.equal(captured.rowCount,1);
  await until(async () => (await f.db.pool.query(`
    SELECT 1 FROM issue_parent_removals WHERE event->'payload'->>'issueId'=$1 AND state='completed'`,
  [parent.id])).rowCount===1 || undefined,'the ordinary child-detachment job completed');
  assert.equal((await f.db.pool.query(`
    SELECT id FROM outbox_events WHERE type='issue.deleted' AND payload->>'issueId'=$1`,[parent.id])).rowCount,0);
  const survivor = await response<Issue>(await f.request(f.admin,'/issues/'+child.key),200);
  assert.equal(survivor.parentId,null);
  const history = await f.db.pool.query(`SELECT 1 FROM issue_history
    WHERE issue_id=$1 AND field='parentId' AND old_value=to_jsonb($2::uuid) AND new_value='null'`,[child.id,parent.id]);
  assert.equal(history.rowCount,1);
});

test('bulk chat delivery routes personal and channel subscriptions, honors silence and deduplicates retries',async t => {
  const f = await issueFixture(t);
  await f.app.get(ChatDelivery).onModuleDestroy();
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const installation = await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',{
    provider:'teams',name:'Дежурная смена',appId:randomUUID(),tenantId:randomUUID(),clientSecret:randomUUID(),
  }),201);
  const {rows:[personal,channel]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO chat_conversations(installation_id,external_id,external_user,name) VALUES
      ($1,'demo-personal','provider-member','Личный чат'),($1,'demo-channel',NULL,'Рабочая группа') RETURNING id`,
  [installation.id]);
  await f.db.pool.query(`INSERT INTO chat_links(installation_id,conversation_id,external_user,user_id)
    VALUES($1,$2,'provider-member',$3)`,[installation.id,personal!.id,f.member.id]);
  await f.db.pool.query('INSERT INTO chat_project_channels VALUES($1,$2)',[f.main.id,channel!.id]);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/chat/subscriptions','POST',{
    channelId:channel!.id,confirmAudience:true,events:['issue.updated'],query:'labels = "внимание"',
  }),201);
  const issues = await Promise.all(['Обновить пакет приёмки','Сверить отгрузку'].map(async title =>
    response<Issue>(await f.request(f.admin,f.list,'POST',{title,assigneeId:f.member.id}),201)));
  const issueIds = issues.map(({id})=>id);
  const operation={kind:'edit',fields:{labels:['внимание']}};
  const enabled = await completion(f,operation,issueIds,true);
  const service = f.app.get(ChatEnqueue);
  await service.enqueue(enabled);
  await service.enqueue(enabled);
  const kinds = async () => (await f.db.pool.query<{kind:string}>(
    "SELECT kind FROM chat_deliveries WHERE issue_id=ANY($1::uuid[]) AND event_type='issue.updated' ORDER BY kind",[issueIds],
  )).rows.map(row=>row.kind);
  const expected = ['channel','channel','personal','personal'];
  assert.deepEqual(await kinds(),expected);
  const silent = await completion(f,{kind:'edit',fields:{title:'Уточнить пакет приёмки'}},issueIds,false);
  await service.enqueue(silent);
  assert.deepEqual(await kinds(),expected);
});
