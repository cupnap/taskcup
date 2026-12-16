import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ProjectSyncReportPage} from '@taskcup/shared';
import {until} from './fixtures/webhooks';
import {PassSource,created,origin,passFixture,sourceIssue} from './fixtures/project-sync-pass';
import {rejected,response} from './issues-fixture';

test('managers can page and export transfer problems while unrelated users cannot read them',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  source.issue=number=>({...sourceIssue(number),description:{text:'Notes',warnings:['unknown-node:diagram','unsafe-link','document-limit']}});
  source.detailsByKind.attachment=[{kind:'attachment',id:'file-1',name:'Oversized',size:Number.MAX_SAFE_INTEGER,
    mediaType:'text/plain',author:null,created,updated:created}];
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  await f.wake();
  await until(async()=>(await f.status())?.problems.find(row=>row.reason==='attachment-size'),'attachment problem was not recorded');
  const path=f.path+'/report?remoteProject='+origin.id;
  const report=await response<ProjectSyncReportPage>(await f.request(f.admin,path),200);
  assert.deepEqual(report.items.find(row=>row.reason==='attachment-size'),
    {reason:'attachment-size',kind:'attachment',sourceId:'file-1',issueKey:sourceIssue(1).key,
      issueUrl:'https://warehouse.example/browse/SHOP-1',size:Number.MAX_SAFE_INTEGER});
  assert.deepEqual(report.items.find(row=>row.reason==='unknown-node')?.warnings,['unknown-node:diagram','unsafe-link']);
  assert.ok(report.items.some(row=>row.reason==='document-limit'));
  assert.equal(report.next,null);
  const pass=await f.passRow();
  await f.db.pool.query(`INSERT INTO peer_project_reports(site_id,remote_id,reason)
    SELECT $1,'=source-'||lpad(n::text,2,'0'),'conflict' FROM generate_series(1,51) n`,[pass!.site_id]);
  const first=await response<{items:unknown[];next:string}>(await f.request(f.admin,path),200);
  assert.equal(first.items.length,50);
  assert.ok(first.next);
  const next=await response<ProjectSyncReportPage>(await f.request(f.admin,path+'&cursor='+encodeURIComponent(first.next)),200);
  assert.equal(next.items.length,report.items.length+1);
  assert.equal(next.next,null);
  assert.ok(next.items.every(row=>!first.items.some(current=>JSON.stringify(current)===JSON.stringify(row))));
  const csv=await f.request(f.admin,f.path+'/report.csv?remoteProject='+origin.id);
  assert.equal(csv.status,200);
  assert.match(csv.headers.get('content-type')??'',/text\/csv/u);
  const text=await csv.text();
  assert.match(text,/attachment-size.*file-1.*SHOP-1/u);
  assert.match(text,/'=source-51/u);
  assert.match(text,/unknown-node:diagram unsafe-link/u);
  assert.equal((await f.request(f.outsider,path)).status,404);
});

test('unknown source access blocks project creation until the manager confirms it in the audit log',async t=>{
  class UnknownAccess extends PassSource {
    async requiresAccessConfirmation() {return true;}
  }
  const f=await passFixture(t,new UnknownAccess(0));
  const body={...f.selection,mapping:{types:{},statuses:{},priorities:{},people:{}}};
  await rejected(await f.request(f.admin,f.path+'/start','POST',body),409,'PROJECT_ACCESS_CONFIRMATION_REQUIRED');
  assert.equal((await f.db.pool.query('SELECT FROM projects WHERE key=$1',[origin.key])).rowCount,0);
  assert.equal(await f.status(),null);
  const started=await response<{pass:{projectId:string}}>(await f.request(f.admin,f.path+'/start','POST',{...body,confirmUnrestricted:true}),200);
  const {rows:[audit]}=await f.db.pool.query(`SELECT actor_id,object_name FROM audit_entries WHERE project_id=$1
    AND action='peer-sync.manage' AND object_name IS NOT NULL`,[started.pass.projectId]);
  assert.deepEqual(audit,{actor_id:f.admin.id,object_name:'Confirmed source project has no restricted issues'});
  const {rows:[pass]}=await f.db.pool.query('SELECT confirmed_unrestricted FROM peer_project_passes WHERE source_site_id=$1',[f.site.id]);
  assert.equal(pass.confirmed_unrestricted,true);
});
