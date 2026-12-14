import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { DeliveredEvent, Issue } from '@taskcup/shared';
import { io } from 'socket.io-client';
import { until } from './fixtures/webhooks';
import { issueFixture, response, type IssueTestUser } from './issues-fixture';

test('DevOps and Git realtime events project only visible issue links and security records', async t => {
  const f = await issueFixture(t);
  const issue = (title:string) => f.request(f.admin,f.list,'POST',{title}).then(result=>response<Issue>(result,201));
  const visible = await issue('Обновить сверку отгрузки');
  const hidden = await issue('Проверить закрытый склад');
  const security = await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Закрытый склад',ARRAY['role:admin']) RETURNING id`,[f.main.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[security.rows[0]!.id,hidden.id]);

  async function subscribe(user:IssueTestUser) {
    const socket = io(new URL(f.base).origin, {
      transports:['websocket'],reconnection:false,autoConnect:false,timeout:2000,
      extraHeaders:{cookie:user.cookie,origin:'http://taskcup.test'},
    });
    t.after(()=>{socket.disconnect();});
    await new Promise<void>((resolve,reject)=>socket.once('connect',resolve).once('connect_error',reject).connect());
    assert.deepEqual(await socket.timeout(2000).emitWithAck('project.subscribe',{projectId:f.main.id}),{ok:true});
    const live:DeliveredEvent[] = [];
    socket.on('project.event',(event:DeliveredEvent)=>live.push(event));
    return live;
  }

  const viewer = await subscribe(f.viewer);
  const admin = await subscribe(f.admin);
  const buildId = randomUUID();
  const privateId = randomUUID();
  const vulnerabilityId = randomUUID();
  const projectId = f.main.id;
  const {rows:[repository]} = await f.db.pool.query<{id:string}>(`WITH origin AS (
    INSERT INTO vcs_connections(name,provider,base_url) VALUES('Склад','gitlab','https://gitlab.example.test') RETURNING id
  ), repo AS (
    INSERT INTO vcs_repositories(connection_id,external_id,name,path)
    SELECT id,'15','Проверка','warehouse/verification' FROM origin RETURNING id
  ) INSERT INTO vcs_repository_projects(repository_id,project_id) SELECT id,$1 FROM repo RETURNING repository_id AS id`,[projectId]);
  const repositoryId = repository!.id;
  const issueIds = [visible.id,hidden.id];
  const base = {revision:1,deleted:false};
  await f.db.transaction(async tx => {
    tx.publish({type:'devops.changed',payload:{projectId,captures:[
      {...base,id:buildId,kind:'build',status:'successful',issueIds,linkedIssueIds:issueIds},
      {...base,id:privateId,kind:'deployment',status:'failed',issueIds:[hidden.id],linkedIssueIds:[hidden.id]},
      {...base,id:vulnerabilityId,kind:'vulnerability',issueIds:[visible.id],linkedIssueIds:[visible.id]},
    ]}});
    tx.publish({type:'vcs.lifecycle.changed',payload:{projectId,repositoryId,changes:[
      {kind:'pull-request.opened',issueIds},
      {kind:'branch.created',issueIds:[hidden.id]},
    ]}});
    tx.publish({type:'issue.updated',payload:{issueId:visible.id,projectId,actorId:f.admin.id,fields:['title']}});
  });
  for (const [name,events] of [['viewer',viewer],['admin',admin]] as const)
    await until(()=>events.some(event=>event.type==='issue.updated' && event.payload.issueId===visible.id) || undefined,
      'WebSocket marker was not delivered to '+name);
  const devops = viewer.find(event=>event.type==='devops.changed');
  assert.deepEqual(devops?.payload.captures,[
    {...base,id:buildId,kind:'build',status:'successful',issueIds:[visible.id],linkedIssueIds:[visible.id]},
  ]);
  const vcs = viewer.find(event=>event.type==='vcs.lifecycle.changed');
  assert.deepEqual(vcs?.payload.changes,[{kind:'pull-request.opened',issueIds:[visible.id]}]);
  assert.equal(admin.find(event=>event.type==='devops.changed')?.payload.captures.length,3);
  assert.equal(admin.find(event=>event.type==='vcs.lifecycle.changed')?.payload.changes.length,2);
});
