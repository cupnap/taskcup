import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Action,AuditEntry,DetectionDetail,Issue,Page} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {alertsPath,auditCoverage,detectionSettings,securityAdmin,waitForAlerts} from './fixtures/security-detect';
import {issueFixture,response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const journal = async (f:Fixture,query:string) =>
  (await response<Page<AuditEntry>>(await f.request(f.admin,'/admin/audit?limit=100&'+query),200)).items;

test('PH issue, archive and audit exports are journaled with the person, row count and filter',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const issues:Issue[] = [];
  for (const title of ['Отчёт по остаткам','Сверка поставок','Архивная заявка'])
    issues.push(await response<Issue>(await f.request(f.admin,f.list,'POST',{title}),201));
  await response(await f.request(f.admin,'/issues/'+issues[2]!.key+'/archive','POST'),204);
  const q = 'project = SHIP ORDER BY key';
  const csv = await f.request(f.admin,'/query/export?'+new URLSearchParams({q,columns:'key,title'}));
  assert.equal(csv.status,200);
  const rows = (await csv.text()).trim().split('\r\n').length-1;
  assert.ok(rows>=2);
  const archive = await f.request(f.admin,'/projects/'+f.main.id+'/issue-ops/archive/export?q=Архивная');
  assert.equal(archive.status,200);
  await archive.text();
  await (await f.request(f.admin,'/admin/audit/export?format=jsonl&action=query.export')).text();
  const [search] = await journal(f,'action=query.export');
  assert.deepEqual([search?.actorId,search?.via,search?.area,search?.details],
    [f.admin.id,'session','content',{method:'GET',route:'/query/export',rows,filter:q}]);
  const [archived] = await journal(f,'action=issue-ops.archive.export');
  assert.deepEqual([archived?.actorId,archived?.projectId,archived?.details],
    [f.admin.id,f.main.id,{method:'GET',route:'/projects/:projectId/issue-ops/archive/export',rows:1,filter:'Архивная'}]);
  const [own] = await journal(f,'action=audit.export');
  assert.deepEqual(own?.details,{method:'GET',route:'/admin/audit/export',rows:1,filter:'action=query.export'});
  const exported = await (await f.request(f.admin,'/admin/audit/export?format=csv&action=query.export')).text();
  assert.match(exported.split('\r\n')[0]!,/,method,route,rows,filter$/);
  assert.ok(exported.includes(',GET,/query/export,'+rows+','+q));
});

test('reducing audit coverage or weakening detection is journaled separately and alerts even with security coverage off',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  await auditCoverage(f,{},true);
  await auditCoverage(f,{security:'off',content:'base'},false);
  const notes = (await journal(f,'action=audit.manage')).filter(entry=>entry.event==='auditCoverageReduced');
  assert.equal(notes.length,1);
  assert.equal(notes[0]!.actorId,f.admin.id);
  assert.equal(notes[0]!.objectName,'security: advanced → off; content: advanced → base; stream: on → off');
  const [coverageAlert] = await waitForAlerts(f,'controlsWeakened',1);
  assert.deepEqual([coverageAlert?.actorId,coverageAlert?.severity,coverageAlert?.evidence.factors],
    [f.admin.id,'high',['auditCoverage','auditStream']]);
  await detectionSettings(f,{loginThreshold:50,windowMinutes:5});
  await detectionSettings(f,{enabled:false});
  const weakened = (await journal(f,'action=security-detect.manage')).filter(entry=>entry.event==='detectionWeakened');
  assert.deepEqual(weakened.map(entry=>entry.objectName).sort(),['enabled: on → off','loginThreshold: 5 → 50; windowMinutes: 15 → 5']);
  const found = await waitForAlerts(f,'controlsWeakened',3);
  assert.deepEqual(found.map(alert=>alert.evidence.factors).slice(0,2),[['detectionDisabled'],['thresholdRaised','windowShortened']]);
  await detectionSettings(f,{enabled:true,loginThreshold:5});
  assert.equal((await journal(f,'action=security-detect.manage')).filter(entry=>entry.event==='detectionWeakened').length,2);
});

test('alert investigation pages the audit journal and shows it only to audit viewers',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  await detectionSettings(f,{permissionThreshold:60});
  for (let i=0;i<60;i++) await response(await f.request(f.admin,'/permissions/directory/groups','POST',{name:'Группа склада '+i}),201);
  const [alert] = await waitForAlerts(f,'permissionChange',1);
  const route = alertsPath+'/'+alert!.id;
  const detail = await response<DetectionDetail>(await f.request(f.admin,route),200);
  assert.equal(detail.auditActivity.length,50);
  assert.ok(detail.auditNextCursor);
  const next = await response<Page<DetectionDetail['auditActivity'][number]>>(
    await f.request(f.admin,route+'/audit?limit=50&cursor='+detail.auditNextCursor),200);
  assert.ok(next.items.length>=10);
  assert.equal(new Set([...detail.auditActivity,...next.items].map(item=>item.id)).size,detail.auditActivity.length+next.items.length);
  await response(await f.request(f.admin,route+'/audit?cursor=abc'),400);
  await response(await f.request(f.admin,alertsPath+'/'+crypto.randomUUID()+'/audit'),404);
  const access = f.app.get(AccessService);
  const can = access.can.bind(access) as (...args:unknown[])=>Promise<boolean>;
  t.mock.method(access,'can',(...args:unknown[])=>(args[1] as Action)==='audit.view' ? Promise.resolve(false) : can(...args));
  const blind = await response<DetectionDetail>(await f.request(f.admin,route),200);
  assert.deepEqual([blind.auditActivity,blind.auditNextCursor],[[],null]);
  assert.deepEqual(await response(await f.request(f.admin,route+'/audit'),200),{items:[],nextCursor:null});
});
