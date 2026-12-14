import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {DetectionDetail,Issue} from '@taskcup/shared';
import {AuditRetention} from '../src/modules/audit';
import {SecurityDetectionWorker} from '../src/modules/security-detect/correlation';
import {SecurityDetectRetention} from '../src/modules/security-detect/retention';
import {alertsOf,alertsPath,auditCoverage,feed,pauseConsumer,securityAdmin} from './fixtures/security-detect';
import {issueFixture,response} from './issues-fixture';

const contentEvents = ['issue.created','issue.commented'];

test('PI purging an issue from the trash keeps its audit trail until the audit retention period',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  await auditCoverage(f,{content:'full'});
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Удаляемая задача поставки'}),201);
  await response(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:'Комментарий перед удалением'}),201);
  await response(await f.request(f.admin,'/issues/'+issue.key,'DELETE'),204);
  const trail = async () => (await f.db.pool.query<{action:string}>(
    'SELECT action FROM audit_entries WHERE object_id=$1 ORDER BY at,id',[issue.id])).rows.map(row=>row.action);
  const before = await trail();
  assert.ok(before.includes('issue.create'));
  await response(await f.request(f.admin,'/issues/'+issue.key+'/purge-trash','POST',{confirm:true}),204);
  const after = await trail();
  assert.deepEqual(after.filter(action=>action!=='issue-ops.trash.purge'),before);
  assert.ok(after.includes('issue-ops.trash.purge'));
  const {rows:[content]} = await f.db.pool.query(`SELECT count(*)::int AS count FROM audit_entries
    WHERE object_id=$1 AND (object_name IS NOT NULL OR export_filter IS NOT NULL)`,[issue.id]);
  assert.equal(content?.count,0);
  await f.db.pool.query("UPDATE audit_entries SET at=now()-interval '3650 days' WHERE object_id=$1",[issue.id]);
  await f.app.get(AuditRetention).purge();
  assert.deepEqual(await trail(),[]);
});

test('PK a purged issue keeps its DLP alert visible to security administrators until alert retention removes it',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const paused = await pauseConsumer(f,'security-detect.correlate');
  let issue:Issue;
  try {
    issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Доступ',description:'ключ ghp_'+'W'.repeat(36)}),201);
    await feed(f,paused.mark,contentEvents,f.app.get(SecurityDetectionWorker));
  } finally { paused.release(); }
  const [alert] = await alertsOf(f,'dlp');
  assert.equal(alert?.issueId,issue.id);
  await response(await f.request(f.admin,'/issues/'+issue.key,'DELETE'),204);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/purge-trash','POST',{confirm:true}),204);
  const [kept] = await alertsOf(f,'dlp');
  assert.deepEqual([kept?.id,kept?.contentAccess,kept?.issueId,kept?.issueKey,kept?.projectId],[alert!.id,'removed',null,null,f.main.id]);
  const detail = await response<DetectionDetail>(await f.request(f.admin,alertsPath+'/'+alert!.id),200);
  assert.equal(detail.alert.contentAccess,'removed');
  assert.deepEqual(detail.alert.evidence.classifications,['accessToken']);
  await f.db.pool.query("UPDATE security_detect_alerts SET updated_at=now()-interval '181 days' WHERE id=$1",[alert!.id]);
  await f.app.get(SecurityDetectRetention).purge();
  await response(await f.request(f.admin,alertsPath+'/'+alert!.id),404);
});

test('an alert in an issue no security administrator can see still reaches them as a fact without its content',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f,f.outsider.id);
  const title = 'Реквизиты подрядчика';
  const paused = await pauseConsumer(f,'security-detect.correlate');
  let issue:Issue;
  try {
    issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title,description:'Счёт: accounts@contractor.example'}),201);
    const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
      name:'Только руководитель проекта',principals:['user:'+f.admin.id],
    }),201);
    await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
    await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
    await feed(f,paused.mark,contentEvents,f.app.get(SecurityDetectionWorker));
  } finally { paused.release(); }
  const [fact] = await alertsOf(f,'dlp',f.outsider);
  assert.deepEqual([fact?.kind,fact?.projectId,fact?.contentAccess,fact?.issueId,fact?.issueKey,fact?.actorId],
    ['dlp',f.main.id,'restricted',null,null,f.member.id]);
  assert.deepEqual(fact?.evidence.classifications,['emailAddress']);
  const detail = await response<DetectionDetail>(await f.request(f.outsider,alertsPath+'/'+fact!.id),200);
  const body = JSON.stringify(detail);
  for (const hidden of [issue.key,title,'accounts@contractor.example']) assert.ok(!body.includes(hidden),hidden);
  await response(await f.request(f.outsider,alertsPath+'/'+fact!.id,'PATCH',{version:fact!.version,status:'investigating'}),200);
});
