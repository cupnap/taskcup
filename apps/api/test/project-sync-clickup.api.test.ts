import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncMapping,ProjectSyncPreview,RichDocument} from '@taskcup/shared';
import {connectClickUpProjectSource} from '../src/modules/peer-sync/providers/clickup-project';
import {SourceFailure,type ProjectSource,type SourceCheckpoint,type SourceIssue} from '../src/modules/peer-sync/project-source';
import {PeerSyncStore} from '../src/modules/peer-sync/sync-store';
import {attachment,bulkTask,clickUpFixture,comment,driveLink,ids,remoteProject,reply,token} from './fixtures/project-source-clickup';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,rejected,response} from './issues-fixture';

const docs='https://developer.clickup.com/reference/';

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const remote=await clickUpFixture(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string;baseUrl:string}>(await f.request(f.admin,sites,'POST',{provider:'clickup',name:'Acme ClickUp'}),201);
  assert.equal(site.baseUrl,'https://api.clickup.com');
  await f.db.pool.query('UPDATE peer_sites SET base_url=$2 WHERE id=$1',[site.id,remote.origin]);
  const path=sites+'/'+site.id;
  const settings={version:0,enabled:false,actorId:null,syncComments:true,syncAttachments:true,syncWorklogs:true,statuses:[]};
  await response(await f.request(f.admin,path+'/sync','PUT',{...settings,credential:{kind:'token',token}}),200);
  const action=path+'/project-sync',selection={remoteProject};
  const source=()=>connectClickUpProjectSource(f.app.get(PeerSyncStore),{id:site.id,projectId:f.main.id,baseUrl:remote.origin,provider:'clickup',
    version:1,available:true,oauthPeerId:null},{kind:'token',token},new AbortController().signal);
  return {f,remote,site,path,action,selection,settings,source};
}

type Setup=Awaited<ReturnType<typeof setup>>;

async function transfer({f,action,selection}:Setup) {
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  const mapping:ProjectSyncMapping={types:{},statuses:{},people:{},priorities:Object.fromEntries(preview.options.priorities.map(option=>[option.id,
    option.suggested??preview.targets.priorities.find(target=>target.name.toLowerCase()===option.name)?.id??preview.targets.priorities[0]!.id]))};
  await response(await f.request(f.admin,action+'/start','POST',{...selection,confirmUnrestricted:true,mapping}),200);
  return preview;
}

async function settled({f,site}:Setup) {
  return until(async()=>{
    const {rows:[pass]}=await f.db.pool.query<{site_id:string;state:string;last_problem:string|null}>(`SELECT p.site_id,p.state,p.last_problem
      FROM peer_project_passes p WHERE p.source_site_id=$1 AND p.phase='changes' AND p.lease IS NULL AND p.ready_at>clock_timestamp()
      AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`,[site.id]);
    if (pass) assert.notEqual(pass.state,'failed','worker stopped with '+pass.last_problem);
    return pass;
  },'the ClickUp space did not finish its transfer',30_000);
}

async function localIssues(f:Setup['f'],siteId:string) {
  return (await f.db.pool.query<{id:string;key:string;title:string;level:string;parent:string|null}>(`
    SELECT b.remote_id AS id,concat(p.key,'-',i.number) AS key,i.title,CASE WHEN t.subtask THEN 'subtask' ELSE 'standard' END AS level,
      parent.remote_id AS parent
    FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id JOIN projects p ON p.id=i.project_id JOIN issue_types t ON t.id=i.type_id
    LEFT JOIN peer_sync_bindings parent ON parent.site_id=b.site_id AND parent.issue_id=i.parent_id
    WHERE b.site_id=$1 ORDER BY b.remote_id`,[siteId])).rows;
}

test(docs+'getfilteredteamtasks and '+docs+'gettask transfer a space with hierarchy, checklists, comments, files, time and people',async t=>{
  const setupResult=await setup(t);
  const {f,remote,action}=setupResult;
  const projects=await response<{items:{id:string;key:string;name:string}[]}>(await f.request(f.admin,action+'/projects'),200);
  assert.deepEqual(projects.items.map(({id,key,name})=>({id,key,name})),[{id:remoteProject,key:'PRODUCT',name:'Product'}]);
  const preview=await transfer(setupResult);
  assert.deepEqual(preview.counts,{issues:4,comments:2,attachments:1,worklogs:1,people:1,fields:2,components:1});
  assert.deepEqual(preview.options.statuses.map(row=>row.id).sort(),['complete','in progress','to do']);
  assert.deepEqual(preview.options.types.map(row=>row.name).sort(),['Bug','Milestone','Subtask','Task']);
  assert.deepEqual(preview.options.people.map(row=>row.id),['183']);
  assert.equal(preview.fields?.length,2);
  const pass=await settled(setupResult);
  const rows=await localIssues(f,pass.site_id);
  assert.deepEqual(rows.map(({id,level,parent})=>({id,level,parent})),[
    {id:ids.story,level:'standard',parent:null},{id:ids.subtask,level:'subtask',parent:ids.story},
    {id:ids.other,level:'standard',parent:null},{id:ids.nested,level:'subtask',parent:ids.story},
  ]);
  const story=rows.find(row=>row.id===ids.story)!;
  assert.ok(story.key.startsWith('PRODUCT-'));
  const card=await response<{title:string;labels:string[];dueDate:string|null;descriptionDocument:RichDocument}>(
    await f.request(f.admin,'/issues/'+story.key),200);
  assert.equal(card.title,'Count warehouse stock');
  assert.deepEqual(card.labels,['stock']);
  assert.equal(card.dueDate,'2026-01-01');
  const tasks=card.descriptionDocument.content.filter(block=>block.type==='taskList');
  assert.deepEqual(tasks.flatMap(list=>list.type==='taskList'?list.content.map(item=>item.type==='taskItem'?item.attrs.state:''):[]),['DONE','TODO']);
  const {rows:comments}=await f.db.pool.query<{body:string}>(`SELECT c.body FROM issue_comments c JOIN peer_sync_bindings b ON b.issue_id=c.issue_id
    WHERE b.site_id=$1 AND b.remote_id=$2 ORDER BY c.created_at`,[pass.site_id,ids.story]);
  assert.equal(comments.length,2);
  assert.match(comments[0]!.body,/shelf 4/u);
  assert.equal(comments[1]!.body.trim(),reply.comment_text);
  const {rows:work}=await f.db.pool.query<{seconds:number}>(`SELECT w.seconds FROM worklog_entries w JOIN peer_sync_bindings b ON b.issue_id=w.issue_id
    WHERE b.site_id=$1 AND b.remote_id=$2`,[pass.site_id,ids.story]);
  assert.deepEqual(work,[{seconds:5400}]);
  const {rows:[file]}=await f.db.pool.query<{local:string}>(`SELECT r.local_id AS local FROM peer_sync_items r JOIN peer_sync_bindings b ON b.id=r.binding_id
    WHERE b.site_id=$1 AND b.remote_id=$2 AND r.kind='attachment' AND r.remote_id=$3`,[pass.site_id,ids.story,attachment.id]);
  assert.ok(file,'the attachment must be imported');
  const bytes=await f.request(f.admin,'/issues/'+story.key+'/attachments/'+file.local);
  assert.equal(await bytes.text(),'cargo');
  assert.ok(remote.state.downloads>0);
  assert.ok(remote.state.authorizations.every(header=>header===undefined),'the token is sent only to the ClickUp API');
  const links=await until(async()=>{
    const {rows}=await f.db.pool.query<{kind:string;source:string;target:string}>(`SELECT l.kind,sb.remote_id AS source,tb.remote_id AS target
      FROM issue_links l JOIN peer_sync_bindings sb ON sb.issue_id=l.source_id AND sb.site_id=$1
      JOIN peer_sync_bindings tb ON tb.issue_id=l.target_id AND tb.site_id=$1 ORDER BY l.kind`,[pass.site_id]);
    return rows.length===2?rows:undefined;
  },'dependencies and task links must become issue links',20_000);
  assert.deepEqual(links.map(link=>link.kind),['blocks','relates']);
  assert.deepEqual([links[0]!.source,links[0]!.target],[ids.other,ids.subtask]);
  const {rows:warnings}=await f.db.pool.query<{reason:string;codes:string[]|null}>(`SELECT reason,warning_codes AS codes FROM peer_project_reports
    WHERE site_id=$1 AND (remote_id=$2 OR remote_issue_id=$2)`,[pass.site_id,ids.nested]);
  assert.ok(warnings.some(row=>row.reason==='nested-subtask'||row.codes?.includes('nested-subtask')),'flattened nesting is reported');
  assert.ok(remote.state.requests.includes('/comment/'+comment.id+'/reply'));
});

test(docs+'getfilteredteamtasks catches up edits through date_updated windows on the ClickUp clock',async t=>{
  const setupResult=await setup(t);
  const {f,remote,site}=setupResult;
  await transfer(setupResult);
  const pass=await settled(setupResult);
  const before=remote.state.queries.length;
  remote.state.title='Recount warehouse stock';
  remote.state.updated=Date.now()-1000;
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
  await until(async()=>{
    const story=(await localIssues(f,pass.site_id)).find(row=>row.id===ids.story);
    return story?.title==='Recount warehouse stock'||undefined;
  },'the edited ClickUp task did not reach Taskcup',20_000);
  const delta=remote.state.queries.slice(before).find(query=>query.get('order_by')==='updated');
  assert.ok(delta,'catch-up reads tasks ordered by update time');
  assert.equal(delta.get('reverse'),'true');
  assert.equal(delta.get('subtasks'),'true');
  assert.equal(delta.get('include_closed'),'true');
  assert.ok(Number(delta.get('date_updated_gt'))>0,'catch-up is bounded by the previous watermark');
  assert.equal((await localIssues(f,pass.site_id)).length,4);
});

test(docs+'rate-limits turns 429 into a retry timed by Retry-After or X-RateLimit-Reset',async t=>{
  const {f,remote,action,selection,source}=await setup(t);
  remote.state.status=429;
  await assert.rejects((await source()).projects(null),(error:unknown)=>{
    assert.ok(error instanceof SourceFailure);
    assert.equal(error.reason,'retry');
    assert.ok(error.retryAfterMs!>=15_000 && error.retryAfterMs!<=18_000,'wait until X-RateLimit-Reset: '+error.retryAfterMs);
    return true;
  });
  remote.state.retryAfter='3';
  await assert.rejects((await source()).projects(null),(error:unknown)=>error instanceof SourceFailure && error.reason==='retry' && error.retryAfterMs===3000);
  await rejected(await f.request(f.admin,action+'/preview','POST',selection),503,'PROJECT_SOURCE_UNAVAILABLE');
});

test('https://developer.clickup.com/docs/common_errors: a revoked token asks to reconnect and a hidden task is unavailable',async t=>{
  const {f,remote,path,action,settings,source}=await setup(t);
  remote.state.status=403;
  await assert.rejects((await source()).details({id:remoteProject,key:'PRODUCT',name:'Product'},{id:ids.story,key:'CU'+ids.story.toUpperCase()+'-1'},
    'attachment',null,{projectKey:'PRODUCT'}),(error:unknown)=>error instanceof SourceFailure && error.reason==='unavailable');
  remote.state.status=200;
  await response(await f.request(f.admin,path+'/sync','PUT',{...settings,version:1,credential:{kind:'token',token:'pk_183_REVOKED'}}),200);
  await rejected(await f.request(f.admin,action+'/projects'),409,'PROJECT_SOURCE_AUTHORIZATION');
});

test('a ClickUp site transfers projects only and keeps pair synchronization and OAuth for Jira and Taskcup',async t=>{
  const {f,path,settings}=await setup(t);
  const {error}=await response<{error:{code:string;message:string}}>(
    await f.request(f.admin,path+'/sync','PUT',{...settings,version:1,enabled:true,actorId:f.admin.id}),409);
  assert.equal(error.code,'PEER_SYNC_PAIRS_UNSUPPORTED');
  const oauth=await f.request(f.admin,path+'/sync','PUT',{...settings,version:1,credential:{kind:'jira-oauth',clientId:'clickup-app',clientSecret:'secret'}});
  assert.equal(oauth.status,400);
  const other=await f.request(f.admin,'/projects/'+f.main.id+'/peer-sites','POST',{provider:'clickup',name:'Other',baseUrl:'https://clickup.example'});
  assert.equal(other.status,400,'the ClickUp API address is fixed');
});

const space={id:remoteProject,key:'PRODUCT',name:'Product'};

// Pages the snapshot like the transfer worker: a rate-limited call is repeated once the limit window resets.
async function snapshot(client:ProjectSource,reset:()=>void,calls=60) {
  const seen:SourceIssue[]=[];
  let cursor:SourceCheckpoint={page:null,watermark:null},retries=0;
  for (let call=0;call<calls;call++) {
    try {
      const page=await client.issues(space,cursor,{projectKey:'PRODUCT'});
      seen.push(...page.items);
      if (page.next===null) return {seen,retries,done:true};
      cursor={page:page.next,watermark:page.watermark};
    } catch (error) {
      if (!(error instanceof SourceFailure) || error.reason!=='retry' || error.retryAfterMs===undefined) throw error;
      retries++;
      reset();
    }
  }
  return {seen,retries,done:false};
}

test(docs+'getfilteredteamtasks: a space whose tasks all have checklists finishes under 100 requests per minute',async t=>{
  const {remote,source}=await setup(t);
  remote.state.bulk=Array.from({length:150},(_,index)=>bulkTask(index));
  remote.state.budget=100;
  const result=await snapshot(await source(),()=>{remote.state.budget=100;});
  assert.ok(result.done,'the snapshot must finish; rate-limited retries: '+result.retries);
  const ids=result.seen.map(issue=>issue.id);
  assert.equal(new Set(ids).size,154);
  assert.equal(ids.length,154,'no task is read twice');
  const checked=result.seen.find(issue=>issue.id===remote.state.bulk[120]!.row.id);
  assert.ok(checked?.availability==='available' && JSON.stringify(checked.description.document).includes('Weigh boxes'),'checklist items come from the full task record');
});

test(docs+'getfilteredteamtasks pages a space whichever direction reverse sorts it',async t=>{
  const {remote,source}=await setup(t);
  remote.state.bulk=Array.from({length:230},(_,index)=>bulkTask(index,false));
  for (const descending of [false,true]) {
    remote.state.descending=descending;
    const result=await snapshot(await source(),()=>{});
    assert.ok(result.done);
    const ids=result.seen.map(issue=>issue.id);
    assert.equal(ids.length,234,'descending='+descending);
    assert.equal(new Set(ids).size,234,'descending='+descending);
  }
});

test(docs+'gettask lists uploaded files only, not documents linked from Google Drive',async t=>{
  const {remote,source}=await setup(t);
  remote.state.links=true;
  const page=await (await source()).details(space,{id:ids.story,key:'CU'+ids.story.toUpperCase()+'-1'},'attachment',null,{projectKey:'PRODUCT'});
  assert.deepEqual(page.items.map(item=>item.id),[attachment.id]);
  assert.ok(!page.items.some(item=>item.id===driveLink.id));
});
