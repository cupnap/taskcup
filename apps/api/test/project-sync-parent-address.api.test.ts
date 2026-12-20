import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncReportPage} from '@taskcup/shared';
import type {SourceParent} from '../src/modules/peer-sync/project-source';
import {externalIssueUrl} from '../src/modules/peer-sync/providers/source-links';
import {PassSource,origin,passFixture,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

// Web addresses of issues: https://docs.github.com/en/rest/issues/issues (html_url), https://docs.gitlab.com/api/issues/ (web_url),
// https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/get-work-item?view=azure-devops-rest-7.1 (_links.html).
test('a parent outside the transferred project gets the address its tracker opens, or none',()=>{
  for (const [provider,base,parent,url] of [
    ['github','https://api.github.com',{id:'7',key:'acme/docks#7'},'https://github.com/acme/docks/issues/7'],
    ['github','https://git.example/api/v3',{id:'7',key:'acme/docks#7'},'https://git.example/acme/docks/issues/7'],
    ['github','https://api.github.com',{id:'7',key:'DOCKS-7'},null],
    ['gitlab','https://gitlab.com',{id:'9007',key:'acme/yard/docks#7'},'https://gitlab.com/acme/yard/docks/-/issues/7'],
    ['gitlab','https://git.example/gitlab',{id:'9007',key:'acme/docks#7'},'https://git.example/gitlab/acme/docks/-/issues/7'],
    ['gitlab','https://gitlab.com',{id:'9007',key:'DOCKS-7'},null],
    ['azure-devops','https://dev.azure.com/acme',{id:'104',key:'#104'},'https://dev.azure.com/acme/_workitems/edit/104'],
    ['trello','https://api.trello.com',{id:'5f1a',key:'YARD-3'},null],
    ['monday','https://api.monday.com',{id:'77',key:'YARD-3'},null],
    ['github','https://api.github.com',{id:'7',key:'DOCKS-7',url:'https://github.com/acme/yard/issues/7'},'https://github.com/acme/yard/issues/7'],
    ['jira-cloud','https://acme.atlassian.net',{id:'10602',key:'OTHER-62'},'https://acme.atlassian.net/browse/OTHER-62'],
    ['jira-data-center','https://jira.example',{id:'10602',key:'OTHER-62'},'https://jira.example/browse/OTHER-62'],
    ['taskcup','https://tasks.example',{id:'10602',key:'OTHER-62'},'https://tasks.example/browse/OTHER-62'],
  ] satisfies [string,string,SourceParent,string|null][])
    assert.equal(externalIssueUrl(provider,base,parent),url,provider+' '+parent.key);
});

async function transfer(t:TestContext,provider:string,baseUrl:string,parent:SourceParent) {
  const source=new PassSource(1);
  source.issue=number=>({...sourceIssue(number),parent});
  const f=await passFixture(t,source);
  await f.db.pool.query('UPDATE peer_sites SET provider=$1,base_url=$2',[provider,baseUrl]);
  await f.start();
  await f.idle();
  const {items}=await response<ProjectSyncReportPage>(await f.request(f.admin,f.path+'/report?remoteProject='+origin.id),200);
  const links=(await f.db.pool.query<{url:string}>("SELECT data->'object'->>'url' AS url FROM issue_remote_links")).rows.map(row=>row.url);
  return {links,reported:items.filter(row=>row.reason==='external-parent').map(row=>[row.issueKey,row.values??null])};
}

test('an Azure DevOps parent of another project links to its work item',async t=>{
  assert.deepEqual(await transfer(t,'azure-devops','https://dev.azure.com/acme',{id:'104',key:'#104',outside:true}),
    {links:['https://dev.azure.com/acme/_workitems/edit/104'],reported:[['SHOP-1',null]]});
});

test('a parent without a known address is named in the report instead of a dead link',async t=>{
  assert.deepEqual(await transfer(t,'gitlab','https://gitlab.com',{id:'9007',key:'YARD-7',outside:true,title:'Yearly audit'}),
    {links:[],reported:[['SHOP-1',['YARD-7','Yearly audit']]]});
});

test('a dead parent address of an earlier version is corrected although the issue did not change, an edited link is not',async t=>{
  const source=new PassSource(3);
  source.issue=number=>({...sourceIssue(number),parent:number===3?{id:'9007',key:'YARD-7',outside:true}:{id:'104',key:'#104',outside:true}});
  const f=await passFixture(t,source),db=f.db.pool;
  await db.query("UPDATE peer_sites SET provider='azure-devops',base_url='https://dev.azure.com/acme'");
  await f.start();
  const pass=await f.idle(),edited='https://wiki.example/yearly-audit';
  const rows=async()=>(await db.query<{key:string;url:string}>(`SELECT i.number::text AS key,l.data->'object'->>'url' AS url
    FROM issue_remote_links l JOIN issues i ON i.id=l.issue_id ORDER BY i.number`)).rows.map(row=>[row.key,row.url]);
  await db.query(`UPDATE issue_remote_links l SET data=jsonb_set(data,'{object,url}',to_jsonb(CASE i.number WHEN 1 THEN $1::text WHEN 2 THEN $2 ELSE $3 END))
    FROM issues i WHERE i.id=l.issue_id`,['https://dev.azure.com/browse/%23104',edited,'https://dev.azure.com/browse/YARD-7']);
  const reads=()=>source.calls.filter(call=>call.operation==='issues').length;
  const before=reads();
  await db.query('UPDATE peer_project_passes SET next_snapshot_at=clock_timestamp(),ready_at=clock_timestamp() WHERE site_id=$1',[pass.site_id]);
  await until(()=>reads()>before||undefined,'the snapshot did not start',20_000);
  await f.idle();
  assert.deepEqual(await rows(),[['1','https://dev.azure.com/acme/_workitems/edit/104'],['2',edited],['3','https://dev.azure.com/acme/_workitems/edit/9007']]);
});

const trackers=[['jira-cloud','https://acme.atlassian.net'],['azure-devops','https://dev.azure.com/acme']] as const;
type ParentLink={id:string;globalId:string;relationship:string;object:{url:string;title:string}};

async function parentLink(t:TestContext,provider:string,baseUrl:string) {
  const source=new PassSource(1);
  const state={parent:{id:'104',key:'OTHER-61',outside:true} as SourceParent,title:'Recount'};
  source.issue=number=>({...sourceIssue(number),title:state.title,parent:state.parent});
  const f=await passFixture(t,source);
  await f.db.pool.query('UPDATE peer_sites SET provider=$1,base_url=$2',[provider,baseUrl]);
  await f.start();
  const pass=await f.idle(),path='/issues/SHOP-1/remote-links';
  const shown=async()=>(await response<{items:ParentLink[]}>(await f.request(f.admin,path),200)).items;
  const snapshot=async()=>{
    const reads=()=>source.calls.filter(call=>call.operation==='issues').length,before=reads();
    await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=clock_timestamp(),ready_at=clock_timestamp() WHERE site_id=$1',[pass.site_id]);
    await until(()=>reads()>before||undefined,'the snapshot did not start',20_000);
    await f.idle();
  };
  const reported=async()=>(await response<ProjectSyncReportPage>(await f.request(f.admin,f.path+'/report?remoteProject='+origin.id),200)).items
    .filter(row=>row.reason==='conflict').length;
  return {f,state,path,shown,snapshot,reported};
}

for (const [provider,baseUrl] of trackers) test(provider+': a parent link corrected or removed in Taskcup belongs to its readers',async t=>{
  const {f,state,path,shown,snapshot,reported}=await parentLink(t,provider,baseUrl);
  const [before]=await shown();
  const object={url:new URL('/browse/OTHER-62',baseUrl).href,title:'OTHER-62'};
  assert.ok((await f.request(f.admin,path+'/'+before!.id,'PUT',{globalId:before!.globalId,relationship:before!.relationship,object})).ok);
  await snapshot();
  assert.deepEqual((await shown()).map(link=>link.object),[object],'an unchanged issue');
  state.title='Recount shelf 4';
  await snapshot();
  assert.deepEqual((await shown()).map(link=>link.object),[object],'another field changed in the source');
  assert.equal(await reported(),0);
  state.parent={id:'105',key:'OTHER-63',outside:true};
  await snapshot();
  assert.deepEqual((await shown()).map(link=>link.object),[object],'another parent in the source');
  assert.equal(await reported(),1,'the report tells that the source has another parent');
  assert.ok((await f.request(f.admin,path+'/'+before!.id,'DELETE')).ok);
  state.title='Recount shelf 5';
  await snapshot();
  assert.deepEqual(await shown(),[]);
});

for (const [provider,baseUrl] of trackers) test(provider+': an untouched parent link follows the source',async t=>{
  const {state,shown,snapshot}=await parentLink(t,provider,baseUrl);
  state.parent={id:'105',key:'OTHER-63',outside:true};
  await snapshot();
  assert.deepEqual((await shown()).map(link=>link.object.title),['OTHER-63']);
  state.parent=undefined as unknown as SourceParent;
  await snapshot();
  assert.deepEqual(await shown(),[]);
});

test('links of an earlier version: only the address the transfer itself wrote is corrected, and none of Jira',async t=>{
  for (const [provider,baseUrl] of trackers) await t.test(provider,async t=>{
    const {f,state,shown,snapshot}=await parentLink(t,provider,baseUrl),dead=new URL('/browse/OTHER-61',baseUrl).href;
    const earlier=async(object:{url:string;title:string})=>{
      await f.db.pool.query("UPDATE issue_remote_links SET data=jsonb_set(data,'{object}',$1::jsonb)",[JSON.stringify(object)]);
      await f.db.pool.query('DELETE FROM peer_project_parent_links');
    };
    for (const edited of [{url:dead,title:'Yearly audit'},{url:new URL('/browse/OTHER-62',baseUrl).href,title:'Yearly audit'}]) {
      await earlier(edited);
      await snapshot();
      state.title+=' again';
      await snapshot();
      assert.deepEqual((await shown()).map(link=>link.object),[edited]);
    }
    await earlier({url:dead,title:'OTHER-61'});
    await snapshot();
    assert.deepEqual((await shown()).map(link=>link.object.url),[provider==='jira-cloud'?dead:baseUrl+'/_workitems/edit/104']);
  });
});
