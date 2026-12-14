import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { deliveries, until, webhookPath, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';
import { issueFixture, response } from './issues-fixture';

test('site backup webhooks require system access and expose only allowlisted archive and maintenance metadata', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const target = await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const events = ['site-export.backup.changed','site-export.schedule.changed','site-export.maintenance.changed','site-export.site.restored'];
  const input = {name:'Архив резервных копий',url:target.url,events};
  await response(await f.request(f.member,'/admin/webhooks','POST',input),403);
  assert.equal((await f.request(f.admin,webhookPath(f),'POST',input)).status,400);
  const {item:{id}} = await response<{item:{id:string}}>(await f.request(f.admin,'/admin/webhooks','POST',input),201);
  const api = '/admin/site-export';
  const backup = await response<{id:string}>(await f.request(f.admin,api+'/backups','POST',{format:'xml'}),202);
  const schedule = await response<{revision:string}>(await f.request(f.admin,api+'/schedule'),200);
  await response(await f.request(f.admin,api+'/schedule','PUT',{
    revision:schedule.revision,enabled:true,format:'xml',intervalHours:12,retentionDays:40,
  }),200);
  const maintenance = await response<{revision:string}>(await f.request(f.admin,api+'/maintenance'),200);
  const message = 'Миграция отчётов по договору «Восточная линия»';
  await response(await f.request(f.admin,api+'/maintenance','PUT',{revision:maintenance.revision,enabled:true,message}),200);
  await f.db.transaction(async tx=>{ tx.publish({type:'site-export.site.restored',payload:{sandbox:false}}); });
  const sent = await until(async () => {
    const rows = await deliveries(f,id);
    return rows.filter(row=>row.status==='delivered').length===events.length ? rows : undefined;
  },'all site backup events were delivered');
  const received = Object.fromEntries(target.requests.map(({body})=>[body.event,body.objects]));
  assert.deepEqual(received,{
    'site-export.backup.changed':[{kind:'site-backup',id:backup.id,format:'xml',state:'queued'}],
    'site-export.schedule.changed':[{kind:'site-backup-schedule',enabled:true,format:'xml'}],
    'site-export.maintenance.changed':[{kind:'site-maintenance',enabled:true}],
    'site-export.site.restored':[{kind:'site-restoration',sandbox:false}],
  });
  const maintenanceEvent = target.requests.find(({body})=>body.event==='site-export.maintenance.changed')!.body.id;
  const delivery = sent.find(row=>row.event_id===maintenanceEvent)!;
  const detail = await response(await f.request(f.admin,'/admin/webhooks/'+id+'/deliveries/'+delivery.id),200);
  for (const data of [target.requests.map(request=>request.body),detail])
    assert.ok(!JSON.stringify(data).includes(message));
});

test('project transfer completion is delivered to project administrators and remains visible in the journal', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const target = await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const path = webhookPath(f);
  const {item:{id}} = await response<{item:{id:string}}>(await f.request(f.admin,path,'POST',{
    name:'Перенос рабочего процесса',url:target.url,events:['site-export.project.imported'],
  }),201);
  const jobId = randomUUID();
  await f.db.transaction(async tx=>{
    tx.publish({type:'site-export.project.imported',payload:{projectId:f.main.id,jobId,mode:'configuration',version:8}});
  });
  const sent = await until(async ()=>(await deliveries(f,id)).find(row=>row.status==='delivered'),'project import event was delivered');
  assert.deepEqual(target.requests[0]?.body.objects,[
    {kind:'project-transfer',id:jobId,projectId:f.main.id,mode:'configuration',version:8},
  ]);
  const detail = path+'/'+id+'/deliveries/'+sent.id;
  await response(await f.request(f.admin,detail),200);
  await response(await f.request(f.outsider,detail),404);
});
