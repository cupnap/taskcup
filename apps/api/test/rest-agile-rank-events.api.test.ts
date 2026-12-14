import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {DeliveredEvent} from '@taskcup/shared';
import {io} from 'socket.io-client';
import {issueFixture, response} from './issues-fixture';
import {createIssue, subscribe, until, webhookIssueId, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';

test('REST rank and its rebalance share one outbox event with individual rank history and reader visibility', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const guard = await createIssue(f,'Сверить пропуск на центральном складе');
  const anchor = await createIssue(f,'Смена грузового терминала');
  const shown = await createIssue(f,'Проверить номера контейнеров');
  const hidden = await createIssue(f,'Закрытая проверка подрядчика');
  const {id:level} = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Внутренняя проверка',principals:['user:'+f.admin.id],
  }),201);
  await response(await f.request(f.admin,'/issues/'+hidden.key+'/security','PUT',{levelId:level}),204);

  await f.db.pool.query(`UPDATE issues i SET board_rank_override=setup.rank
    FROM (VALUES ($1::uuid,'000000000000000000000001'),($2::uuid,'000000000000000000000003')) setup(id,rank)
    WHERE i.id=setup.id`,[guard.id,anchor.id]);
  const {rows:before} = await f.db.pool.query<{id:string;rank:string}>(
    'SELECT id,board_rank AS rank FROM issues WHERE id=ANY($1::uuid[])',[ [shown.id,hidden.id] ],
  );

  const {rows:[service]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO users(email,name,service_account) VALUES('rank-events@example.test','Сверка склада',true) RETURNING id",
  );
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[f.main.id,service!.id]);
  const receiver = await webhookReceiver(t, ({reply}) => reply.writeHead(204).end());
  await subscribe(f,receiver.url,{actorId:service!.id,events:['issue.updated','rest.rank.changed']});
  const {rows:[rule]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO automation_rules(name,actor_id,owner_id,project_id,project_ids,enabled,notify_on_error,trigger,steps)
    VALUES ('Повторная проверка после перестановки',$1,$1,$2,ARRAY[$2]::uuid[],true,false,$3,$4) RETURNING id`,
  [f.admin.id,f.main.id,JSON.stringify({kind:'events',events:['issue.field.changed'],fields:['rank']}),
    JSON.stringify([{kind:'condition',condition:{kind:'field',field:'title',operator:'empty',value:''}}])]);

  const socket = io(new URL(f.base).origin,{
    transports:['websocket'],autoConnect:false,reconnection:false,timeout:2000,
    extraHeaders:{cookie:f.viewer.cookie,origin:'http://taskcup.test'},
  });
  t.after(() => {socket.disconnect();});
  await new Promise<void>((resolve,reject) => {
    socket.once('connect',resolve);
    socket.once('connect_error',reject);
    socket.connect();
  });
  assert.deepEqual(await socket.timeout(2000).emitWithAck('project.subscribe',{projectId:f.main.id}),{ok:true});
  const received:DeliveredEvent[] = [];
  socket.on('project.event',(event:DeliveredEvent) => received.push(event));

  const {rows:[watermark]} = await f.db.pool.query<{position:string}>(
    'SELECT max(position)::text AS position FROM outbox_events',
  );
  await response(await f.request(f.admin,'/../rest/agile/1.0/issue/rank','PUT',{
    issues:[shown.key,hidden.id],rankBeforeIssue:anchor.key,
  }),204);
  const {rows:events} = await f.db.pool.query<{type:string;payload:{issueIds:string[];rebalancedIssueIds:string[]}}>(`
    SELECT type,payload FROM outbox_events WHERE position>$1 ORDER BY position`,[watermark!.position]);
  const rankEvents = events.filter(({type}) => ['rest.rank.changed','issue.updated','board.rank.rebalanced'].includes(type));
  assert.deepEqual(rankEvents.map(({type}) => type),['rest.rank.changed']);
  assert.deepEqual(rankEvents[0]!.payload.issueIds,[shown.id,hidden.id]);
  assert.ok(rankEvents[0]!.payload.rebalancedIssueIds.includes(guard.id));
  const {rows:changes} = await f.db.pool.query<{id:string;before:string;after:string;current:string}>(
    `SELECT h.issue_id AS id,h.old_value#>>'{}' AS before,h.new_value#>>'{}' AS after,i.board_rank AS current
     FROM issue_history h JOIN issues i ON i.id=h.issue_id WHERE h.field='rank' AND h.issue_id=ANY($1::uuid[]) ORDER BY h.issue_id`,
    [[shown.id,hidden.id]],
  );
  assert.equal(changes.length,2);
  for (const change of changes) {
    assert.equal(change.before,before.find(({id}) => id === change.id)?.rank);
    assert.equal(change.after,change.current);
    assert.notEqual(change.after,change.before);
  }

  for (const type of ['issue.updated','rest.rank.changed']) {
    const body = await until(() => receiver.requests.find(({body}) => body.event === type)?.body,'rank webhook ' + type);
    assert.deepEqual(body.objects.map(webhookIssueId),[shown.id]);
    assert.ok(!JSON.stringify(body).includes(hidden.id));
    const [visible] = body.objects;
    assert.ok(visible?.kind === 'issue');
    assert.deepEqual(visible.changes?.map(({field}) => field),['rank']);
  }
  const runs = await until(async () => {
    const {rows} = await f.db.pool.query<{id:string;historyIds:string[]}>(
      'SELECT issue_id AS id, context->\'historyIds\' AS "historyIds" FROM automation_runs WHERE rule_id=$1',[rule!.id],
    );
    return rows.length === 2 ? rows : undefined;
  },'individual automation runs for ranked issues');
  assert.deepEqual(runs.map(({id}) => id).sort(),[shown.id,hidden.id].sort());
  assert.ok(runs.every(({historyIds}) => historyIds.length === 1));
  await until(() => received.find(event => event.type === 'board.rank.rebalanced' && event.payload.issueId === guard.id),
    'visible rank rebalance');
  assert.ok(received.some(event => event.type === 'issue.updated' && event.payload.issueId === shown.id &&
    event.payload.fields.includes('rank')));
  assert.ok(!JSON.stringify(received).includes(hidden.id));
});
