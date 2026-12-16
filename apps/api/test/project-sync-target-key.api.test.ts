import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ProjectSyncPreview,ProjectSyncStatus} from '@taskcup/shared';
import type {ProjectSource} from '../src/modules/peer-sync/project-source';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';
import {searchIssues} from '../src/modules/peer-sync/providers/jira-project-issues';
import {issue} from './fixtures/project-source-jira';
import {origin,passFixture,PassSource} from './fixtures/project-sync-pass';
import {rejected,response} from './issues-fixture';

test('Jira target key avoids reserved keys and tracks renumbered issues by remote id',async t=>{
  const description={version:1,type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'Исходная задача',
    marks:[{type:'link',attrs:{href:'https://warehouse.example/browse/SHOP-15'}}]}]}]};
  const row={...issue,fields:{...issue.fields,project:origin,description,comment:{total:0},worklog:{total:0},attachment:[]}};
  const transport={site:{baseUrl:'https://warehouse.example'},readPage:async(path:string)=>{
    const data=path==='/serverInfo'?{serverTime:row.fields.updated}:{isLast:true,issues:[row]};
    return {status:200,headers:{},body:Buffer.from(JSON.stringify(data))};
  }} as unknown as PeerTransport;
  const source=Object.assign(new PassSource(),{
    issues:(...args:Parameters<ProjectSource['issues']>)=>searchIssues(transport,...args,false),
    changes:(...args:Parameters<ProjectSource['changes']>)=>searchIssues(transport,...args,true),
  });
  const f=await passFixture(t,source);
  const old=await f.project(origin.key);
  await f.db.pool.query("UPDATE projects SET key='STOCK' WHERE id=$1",[old.id]);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
  assert.equal(preview.keyOccupied,true);
  assert.equal(preview.project.key,origin.key);
  const start=(targetKey?:string)=>f.request(f.admin,f.path+'/start','POST',{...f.selection,
    targetKey,mapping:{types:{},statuses:{},priorities:{},people:{}}});
  await rejected(await start(),409,'PROJECT_KEY_OCCUPIED');
  await rejected(await start('STOCK'),409,'PROJECT_KEY_OCCUPIED');
  const {pass}=await response<ProjectSyncStatus>(await start('ORDERS'),200);
  const {site_id:siteId}=await f.idle();
  const local=()=>f.request(f.admin,'/issues/ORDERS-15').then(r=>response<{id:string;title:string;key:string;descriptionDocument:unknown}>(r,200));
  const first=await local();
  assert.equal(first.key,'ORDERS-15');
  assert.equal(first.title,issue.fields.summary);
  const cardPath='/projects/'+pass!.projectId+'/imported-issue-cards/'+siteId+'/';
  assert.ok(JSON.stringify(first.descriptionDocument).includes('/api'+cardPath+issue.key));
  row.key='SHOP-99';
  row.fields.summary='Повторная сверка';
  row.fields.updated='2025-01-18T12:15:31.123+0000';
  await f.wake();
  await f.idle();
  const next=await local();
  assert.equal(next.id,first.id);
  assert.equal(next.title,row.fields.summary);
  for (const key of [issue.key,row.key]) {
    const card=await fetch(f.base+cardPath+key,{headers:{cookie:f.admin.cookie},redirect:'manual'});
    assert.equal(card.status,303);
    assert.equal(card.headers.get('location'),'/browse/ORDERS-15');
  }
  const {rows}=await f.db.pool.query(`SELECT p.source_key,b.remote_key,b.remote_id,i.number FROM peer_project_passes p
    JOIN peer_sync_bindings b ON b.site_id=p.site_id JOIN issues i ON i.id=b.issue_id WHERE i.project_id=$1`,[pass!.projectId]);
  assert.deepEqual(rows,[{source_key:origin.key,remote_key:row.key,remote_id:row.id,number:15}]);
});
