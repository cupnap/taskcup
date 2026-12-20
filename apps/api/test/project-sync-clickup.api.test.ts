import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {RichDocument} from '@taskcup/shared';
import {SourceFailure,type ProjectSource,type SourceCheckpoint,type SourceIssue} from '../src/modules/peer-sync/project-source';
import {WorkflowPublication} from '../src/modules/workflow';
import {PeerSyncStore} from '../src/modules/peer-sync/sync-store';
import {attachment,bulkTask,comment,driveFolder,driveLink,helperInterval,ids,interval,remoteProject,reply,task} from './fixtures/project-source-clickup';
import {clickUpSetup,settled,transfer,type ClickUpSetup} from './fixtures/project-sync-clickup';
import {until} from './fixtures/webhooks';
import {rejected,response} from './issues-fixture';

const docs='https://developer.clickup.com/reference/';

async function localIssues(f:ClickUpSetup['f'],siteId:string) {
  return (await f.db.pool.query<{id:string;key:string;title:string;level:string;parent:string|null}>(`
    SELECT b.remote_id AS id,concat(p.key,'-',i.number) AS key,i.title,CASE WHEN t.subtask THEN 'subtask' ELSE 'standard' END AS level,
      parent.remote_id AS parent
    FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id JOIN projects p ON p.id=i.project_id JOIN issue_types t ON t.id=i.type_id
    LEFT JOIN peer_sync_bindings parent ON parent.site_id=b.site_id AND parent.issue_id=i.parent_id
    WHERE b.site_id=$1 ORDER BY b.remote_id`,[siteId])).rows;
}

test(docs+'getfilteredteamtasks and '+docs+'gettask transfer a space with hierarchy, checklists, comments, files, time and people',async t=>{
  const setupResult=await clickUpSetup(t);
  const {f,remote,action}=setupResult;
  const projects=await response<{items:{id:string;key:string;name:string}[]}>(await f.request(f.admin,action+'/projects'),200);
  assert.deepEqual(projects.items.map(({id,key,name})=>({id,key,name})),[{id:remoteProject,key:'PRODUCT',name:'Product'}]);
  const preview=await transfer(setupResult);
  assert.deepEqual(preview.counts,{issues:4,comments:2,attachments:1,worklogs:1,people:1,fields:3,components:1});
  assert.deepEqual(preview.options.statuses.map(row=>row.id).sort(),['complete','in progress','to do']);
  assert.deepEqual(preview.options.types.map(row=>row.name).sort(),['Bug','Milestone','Subtask','Task']);
  assert.deepEqual(preview.options.people.map(row=>row.id),['183']);
  assert.equal(preview.fields?.length,3);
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
  const {rows:work}=await f.db.pool.query<{seconds:number;comment:string}>(`SELECT w.seconds,w.comment FROM worklog_entries w JOIN peer_sync_bindings b ON b.issue_id=w.issue_id
    WHERE b.site_id=$1 AND b.remote_id=$2`,[pass.site_id,ids.story]);
  assert.deepEqual(work,[{seconds:5400,comment:'Recounted shelf 4'}]);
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
    return rows.length===3?rows:undefined;
  },'dependencies, task links and nesting must become issue links',20_000);
  assert.deepEqual(links.map(link=>link.kind),['blocks','relates','relates']);
  assert.ok(links.some(link=>[link.source,link.target].sort().join()===[ids.nested,ids.subtask].sort().join()),'a nested subtask is linked to its direct parent');
  assert.deepEqual([links[0]!.source,links[0]!.target],[ids.other,ids.subtask]);
  const {rows:reports}=await f.db.pool.query<{reason:string}>('SELECT reason FROM peer_project_reports WHERE site_id=$1 AND remote_id=$2',[pass.site_id,ids.nested]);
  assert.ok(reports.some(row=>row.reason==='nested-subtask'),'flattened nesting is reported');
  assert.ok(remote.state.requests.includes('/comment/'+comment.id+'/reply'));
});

test(docs+'getfilteredteamtasks catches up edits through date_updated windows on the ClickUp clock',async t=>{
  const setupResult=await clickUpSetup(t);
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
  const {f,remote,action,selection,source}=await clickUpSetup(t);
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
  const {f,remote,path,action,settings,source}=await clickUpSetup(t);
  remote.state.status=403;
  await assert.rejects((await source()).details({id:remoteProject,key:'PRODUCT',name:'Product'},{id:ids.story,key:'CU'+ids.story.toUpperCase()+'-1'},
    'attachment',null,{projectKey:'PRODUCT'}),(error:unknown)=>error instanceof SourceFailure && error.reason==='unavailable');
  remote.state.status=200;
  await response(await f.request(f.admin,path+'/sync','PUT',{...settings,version:1,credential:{kind:'token',token:'pk_183_REVOKED'}}),200);
  await rejected(await f.request(f.admin,action+'/projects'),409,'PROJECT_SOURCE_AUTHORIZATION');
});

test('a ClickUp site transfers projects only and keeps pair synchronization and OAuth for Jira and Taskcup',async t=>{
  const {f,path,settings}=await clickUpSetup(t);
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
  const {remote,source}=await clickUpSetup(t);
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
  const {remote,source}=await clickUpSetup(t);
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

test(docs+'gettask turns documents linked from cloud storage into web links next to the uploaded files',async t=>{
  const setupResult=await clickUpSetup(t),{f,remote,source}=setupResult;
  remote.state.links=true;
  const page=await (await source()).details(space,{id:ids.story,key:'CU'+ids.story.toUpperCase()+'-1'},'attachment',null,{projectKey:'PRODUCT'});
  assert.deepEqual(page.items.map(item=>item.id),[attachment.id]);
  assert.deepEqual(page.links,[{id:driveLink.id,title:'Budget.xlsx',url:driveLink.url},
    {id:driveFolder.id,title:'Contracts',url:driveFolder.url}]);
  assert.deepEqual(page.problems??[],[]);
  await transfer(setupResult);
  const pass=await settled(setupResult);
  const {rows}=await f.db.pool.query<{title:string}>(`SELECT l.data->'object'->>'title' AS title FROM issue_remote_links l
    JOIN peer_sync_bindings b ON b.issue_id=l.issue_id WHERE b.site_id=$1 AND b.remote_id=$2 ORDER BY title`,[pass.site_id,ids.story]);
  assert.deepEqual(rows.map(row=>row.title),['Budget.xlsx','Contracts']);
});

// https://help.clickup.com: subtasks nest up to seven levels, and a subtask can be moved to a list of another space.
test(docs+'getfilteredteamtasks keeps subtasks of any depth and a subtask whose parent is in another space',async t=>{
  const setupResult=await clickUpSetup(t),{f,remote}=setupResult;
  const deep='86a1b2c3h',deepest='86a1b2c3j',foreign='86a1b2c3k',child='86a1b2c3m',grandchild='86a1b2c3n';
  const {top_level_parent:_absent,...partial}=task(deepest,5000,{parent:deep});
  remote.state.added=[task(deep,4000,{parent:ids.nested,top_level_parent:ids.story}),partial as ReturnType<typeof task>,
    task(foreign,6000,{name:'Fleet audit',space:{id:'791'}}),task(child,7000,{parent:foreign,top_level_parent:foreign}),
    task(grandchild,8000,{parent:child,top_level_parent:foreign})];
  await transfer(setupResult);
  const pass=await settled(setupResult);
  const rows=await until(async()=>{
    const rows=await localIssues(f,pass.site_id);
    return rows.length===8?rows:undefined;
  },'no subtask may be lost',20_000);
  assert.deepEqual(rows.filter(row=>[deep,deepest,child,grandchild].includes(row.id)).map(({id,level,parent})=>({id,level,parent})),[
    {id:deep,level:'subtask',parent:ids.story},{id:deepest,level:'subtask',parent:ids.story},
    {id:child,level:'standard',parent:null},{id:grandchild,level:'standard',parent:null}]);
  const pairs=await until(async()=>{
    const {rows}=await f.db.pool.query<{pair:string}>(`SELECT least(a.remote_id,b.remote_id)||' '||greatest(a.remote_id,b.remote_id) AS pair FROM issue_links l
      JOIN peer_sync_bindings a ON a.issue_id=l.source_id AND a.site_id=$1 JOIN peer_sync_bindings b ON b.issue_id=l.target_id AND b.site_id=$1
      WHERE l.kind='relates' AND greatest(a.remote_id,b.remote_id)>=$2 ORDER BY pair`,[pass.site_id,deep]);
    return rows.length===3?rows.map(row=>row.pair):undefined;
  },'nested subtasks must be linked to their direct parents',20_000);
  assert.deepEqual(pairs,[ids.nested+' '+deep,deep+' '+deepest,child+' '+grandchild]);
  const {rows:reports}=await f.db.pool.query<{id:string;reason:string}>(`SELECT remote_id AS id,reason FROM peer_project_reports WHERE site_id=$1
    AND reason IN ('nested-subtask','external-parent','missing-parent') ORDER BY remote_id,reason`,[pass.site_id]);
  assert.deepEqual(reports,[{id:ids.nested,reason:'nested-subtask'},{id:deep,reason:'nested-subtask'},{id:deepest,reason:'nested-subtask'},
    {id:child,reason:'external-parent'},{id:grandchild,reason:'external-parent'},{id:grandchild,reason:'nested-subtask'}]);
  const {rows:web}=await f.db.pool.query<{id:string;url:string}>(`SELECT b.remote_id AS id,l.data->'object'->>'url' AS url FROM issue_remote_links l
    JOIN peer_sync_bindings b ON b.issue_id=l.issue_id AND b.site_id=$1 WHERE l.data->>'relationship'='Parent' ORDER BY id`,[pass.site_id]);
  assert.deepEqual(web,[child,grandchild].map(id=>({id,url:'https://app.clickup.com/t/'+foreign})));
});

test(docs+'gettasks transfers archived tasks with their own status and a label, and follows a task archived and restored later',async t=>{
  const setupResult=await clickUpSetup(t),{f,remote,site}=setupResult;
  const old='86a1b2c3p',part='86a1b2c3q',winter={id:'1502',name:'Winter'};
  remote.state.archivedLists=[winter];
  const held={status:'on hold',type:'custom',color:'#aaaaaa',orderindex:3};
  remote.state.added=[task(old,4000,{name:'Old stocktake',archived:true,status:held,list:winter}),
    task(part,5000,{parent:old,top_level_parent:old,list:winter})];
  const preview=await transfer(setupResult);
  assert.deepEqual(preview.options.statuses.map(status=>status.id),['to do','in progress','complete','on hold']);
  const pass=await settled(setupResult);
  const shown=async()=>Object.fromEntries((await f.db.pool.query<{id:string;status:string;labels:string[];components:string[]}>(`
    SELECT b.remote_id AS id,s.name||'/'||s.category AS status,i.labels,
      ARRAY(SELECT c.name FROM issue_components ic JOIN project_components c ON c.id=ic.component_id WHERE ic.issue_id=i.id) AS components
    FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id JOIN issue_statuses s ON s.id=i.status_id WHERE b.site_id=$1`,[pass.site_id])).rows
    .map(({id,...row})=>[id,row]));
  const first=await until(async()=>{
    const rows=await shown();
    return Object.keys(rows).length===6?rows:undefined;
  },'the tasks of an archived list must arrive',20_000);
  assert.deepEqual(first[old],{status:'on hold/in_progress',labels:['archived'],components:['Mobile / Winter']});
  assert.deepEqual(first[part]!.labels,[]);
  assert.equal((await localIssues(f,pass.site_id)).find(row=>row.id===part)?.parent,old);
  const before=first[ids.other]!;
  for (const archived of [true,false]) {
    remote.state.edits.set(ids.other,{archived});
    await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=clock_timestamp(),ready_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
    await until(async()=>(await shown())[ids.other]!.labels.includes('archived')===archived||undefined,'the archive mark must follow ClickUp',20_000);
    assert.equal((await shown())[ids.other]!.status,before.status);
  }
  const {rows}=await f.db.pool.query("SELECT FROM peer_sync_bindings WHERE site_id=$1 AND state='remote-unavailable'",[pass.site_id]);
  assert.equal(rows.length,0);
});

test(docs+'getlists: the catalogue of a space with many archived lists leaves requests for its tasks',async t=>{
  const {remote,source}=await clickUpSetup(t);
  remote.state.archivedLists=Array.from({length:120},(_,index)=>({id:String(2000+index),name:'Season '+index}));
  remote.state.bulk=Array.from({length:100},(_,index)=>bulkTask(index));
  remote.state.budget=100;
  const client=await source(),read=()=>client.issues(space,{page:null,watermark:null},{projectKey:'PRODUCT'});
  // One turn of the transfer may read a page, find the catalogue changed and read the page again with it.
  assert.ok((await read()).items.length);
  const environment=await client.environment!(space);
  assert.ok((await read()).items.length);
  assert.equal(environment.components?.length,121);
  assert.deepEqual(environment.components?.slice(-1),[{id:'1501',name:'Mobile / Sprint Backlog'}]);
  assert.ok(environment.statuses?.some(status=>status.id==='on hold'));
});

test(docs+'getlists: the values, the status and the list of an archived task stay when the catalogue has no requests left for its list',async t=>{
  const setupResult=await clickUpSetup(t),{f,remote,site}=setupResult;
  const old='86a1b2c3p',winter={id:'1502',name:'Winter'},code={id:'7d1e4b52-3c0f-4a86-9e57-2b6f8c9d0a13',name:'Warehouse code',type:'short_text',type_config:{}};
  Object.assign(remote.state,{archivedLists:[winter],archivedFields:[code],activeLists:Array.from({length:20},(_,index)=>({id:String(2000+index),name:'Season '+index}))});
  const row=(fields:object)=>task(old,4000,{name:'Old stocktake',archived:true,status:{status:'on hold',type:'custom'},list:winter,...fields});
  remote.state.added=[row({custom_fields:[{...code,value:'ARCHIVE-17'}]})];
  await transfer(setupResult);
  const pass=await settled(setupResult);
  const shown=async()=>(await f.db.pool.query<{status:string;value:unknown;list:string|null}>(`SELECT s.name||'/'||s.category AS status,
      (SELECT v.value FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id WHERE v.issue_id=i.id AND d.name=$3) AS value,
      (SELECT c.name FROM issue_components ic JOIN project_components c ON c.id=ic.component_id WHERE ic.issue_id=i.id) AS list
    FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id JOIN issue_statuses s ON s.id=i.status_id WHERE b.site_id=$1 AND b.remote_id=$2`,
  [pass.site_id,old,code.name])).rows[0];
  const transferred={status:'on hold/in_progress',value:'ARCHIVE-17',list:'Mobile / Winter'};
  assert.deepEqual(await shown(),transferred);
  const snapshots=()=>remote.state.requests.filter(path=>path==='/list/'+winter.id+'/task').length;
  const again=async()=>{
    const before=snapshots();
    await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=clock_timestamp(),ready_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
    await until(()=>snapshots()>=before+1||undefined,'the snapshot did not start',20_000);
    await settled(setupResult);
  };
  await again();
  assert.deepEqual(await shown(),transferred,'a new snapshot changes nothing');
  remote.state.title='Recount';
  remote.state.updated=Date.now()-1000;
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
  await until(async()=>(await localIssues(f,pass.site_id)).some(issue=>issue.title==='Recount')||undefined,'the edit did not arrive',20_000);
  await settled(setupResult);
  assert.deepEqual(await shown(),transferred,'an edit of another task changes nothing');
  remote.state.added=[row({custom_fields:[code]})];
  await again();
  assert.deepEqual(await shown(),{...transferred,value:null},'a value cleared in ClickUp is cleared here');
});

test('a field and a status named only by an archived task can be mapped before the transfer',async t=>{
  const setupResult=await clickUpSetup(t),{f,remote}=setupResult;
  const old='86a1b2c3p',winter={id:'1502',name:'Winter'},code={id:'7d1e4b52-3c0f-4a86-9e57-2b6f8c9d0a13',name:'Warehouse code',type:'short_text',type_config:{}};
  Object.assign(remote.state,{archivedLists:[winter],archivedFields:[code],activeLists:Array.from({length:20},(_,index)=>({id:String(2000+index),name:'Season '+index}))});
  remote.state.added=[task(old,4000,{name:'Old stocktake',archived:true,status:{status:'on hold',type:'custom'},list:winter,custom_fields:[{...code,value:'ARCHIVE-17'}]})];
  const store=f.app.get(PeerSyncStore);
  const shelf=await response<{id:string}>(await f.request(f.admin,'/custom-fields','POST',{name:'Shelf',kind:'text',renderer:'plain'}),201);
  await store.db.transaction(tx=>f.app.get(WorkflowPublication).appendLocalStatus(tx,{id:f.admin.id,sessionId:'',sysadmin:true},f.main.id,'Parked','in_progress'));
  await transfer(setupResult,preview=>{
    const offered=preview.fields?.find(field=>field.id===code.id);
    assert.ok(offered?.compatible.includes(shelf.id),'the preview offers the field and its destinations');
    const parked=preview.targets.statuses.find(status=>status.name==='Parked')!;
    return {fields:{[code.id]:shelf.id},statuses:{[preview.options.statuses.find(status=>status.name==='on hold')!.id]:parked.id}};
  });
  const pass=await settled(setupResult);
  const {rows}=await f.db.pool.query(`SELECT s.name AS status,v.value FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id JOIN issue_statuses s ON s.id=i.status_id
    LEFT JOIN customfield_values v ON v.issue_id=i.id AND v.field_id=$3 WHERE b.site_id=$1 AND b.remote_id=$2`,[pass.site_id,old,shelf.id]);
  assert.deepEqual(rows,[{status:'Parked',value:'ARCHIVE-17'}]);
});

// During an upgrade two versions share a transfer for a few minutes, and neither may lose what the other has not read.
test('a snapshot begun by another version is continued or starts over and reads every task',async t=>{
  const setupResult=await clickUpSetup(t),{f,remote,site}=setupResult;
  await transfer(setupResult);
  const pass=await settled(setupResult),bound=Date.now()+60_000;
  const window={t:0,n:0,skip:[],from:null,until:bound,project:remoteProject,changes:false};
  for (const [index,page] of [{...window,later:'format'},window].entries()) {
    remote.state.added.push(task('86a1b2c4'+index,4000+index,{}));
    await f.db.pool.query("UPDATE peer_project_passes SET phase='snapshot',checkpoint=$2,ready_at=clock_timestamp() WHERE source_site_id=$1",
      [site.id,{page:JSON.stringify(page),watermark:null,snapshotPage:1}]);
    await until(async()=>(await localIssues(f,pass.site_id)).length===5+index||undefined,'the snapshot must read the new task',20_000);
    await settled(setupResult);
  }
  assert.equal((await f.db.pool.query("SELECT FROM peer_sync_bindings WHERE site_id=$1 AND state='remote-unavailable'",[pass.site_id])).rowCount,0);
});

// Earlier versions reported cloud files and kept no link. The recovery of missed details reads the files of a task again even
// when the task did not change since.
test('cloud links of a task transferred by an earlier version arrive although the task did not change',async t=>{
  const setupResult=await clickUpSetup(t),{f,remote,site}=setupResult;
  await transfer(setupResult);
  const pass=await settled(setupResult);
  remote.state.links=true;
  // An earlier version saves its position without the word that the details were read.
  await f.db.pool.query("UPDATE peer_project_passes SET checkpoint=checkpoint-'details' WHERE site_id=$1",[pass.site_id]);
  const titles=await until(async()=>{
    await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1 AND lease IS NULL',[site.id]);
    const {rows}=await f.db.pool.query<{title:string}>(`SELECT l.data->'object'->>'title' AS title FROM issue_remote_links l
      JOIN peer_sync_bindings b ON b.issue_id=l.issue_id WHERE b.site_id=$1 ORDER BY title`,[pass.site_id]);
    return rows.length?rows.map(row=>row.title):undefined;
  },'the recovery must bring the links',60_000);
  assert.deepEqual(titles,['Budget.xlsx','Contracts']);
});

test(docs+'gettasks reads an archive of any size once, within the rate limit',async t=>{
  const {remote,source}=await clickUpSetup(t);
  remote.state.bulk=Array.from({length:150},(_,index)=>{
    const {row,full}=bulkTask(index);
    return {row:{...row,archived:true},full:{...full,archived:true}};
  });
  for (const archivedListed of [false,true]) {
    Object.assign(remote.state,{archivedListed,budget:100});
    const result=await snapshot(await source(),()=>{remote.state.budget=100;});
    assert.ok(result.done,'the snapshot must finish; rate-limited retries: '+result.retries);
    assert.equal(result.seen.length,154,'archivedListed='+archivedListed);
    assert.equal(new Set(result.seen.map(issue=>issue.id)).size,154);
  }
  const archived=(await (await source()).readIssue!(space,{id:remote.state.bulk[0]!.row.id,key:'X'},{projectKey:'PRODUCT'}));
  assert.ok(archived.availability==='available' && archived.labels.includes('archived'));
});

test(docs+'gettimeentrieswithinadaterange brings the notes of tracked time and names the ones it may not read',async t=>{
  const setupResult=await clickUpSetup(t),{f,remote,source,site}=setupResult;
  remote.state.helper=true;
  remote.state.admin=false;
  await transfer(setupResult);
  const pass=await settled(setupResult);
  const work=async()=>(await f.db.pool.query<{seconds:number;comment:string}>(`SELECT w.seconds,w.comment FROM worklog_entries w
    JOIN peer_sync_bindings b ON b.issue_id=w.issue_id WHERE b.site_id=$1 ORDER BY w.seconds`,[pass.site_id])).rows;
  const reports=async()=>(await f.db.pool.query("SELECT FROM peer_project_reports WHERE site_id=$1 AND reason='worklog-notes' AND remote_issue_id=$2",
    [pass.site_id,ids.story])).rowCount;
  assert.deepEqual(await work(),[{seconds:1800,comment:''},{seconds:5400,comment:'Recounted shelf 4'}]);
  assert.equal(await reports(),1);
  const reread=async(title:string,done:()=>Promise<boolean>)=>{
    remote.state.title=title;
    remote.state.updated=Date.now()-1000;
    await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
    await until(async()=>await done()||undefined,'the time of the task was not read again: '+title,20_000);
  };
  remote.state.admin=true;
  const noted=[{seconds:1800,comment:'Moved the pallets'},{seconds:5400,comment:'Recounted shelf 4'}];
  await reread('Recount',async()=>(await work())[0]!.comment==='Moved the pallets');
  assert.deepEqual(await work(),noted);
  assert.equal(await reports(),0);
  remote.state.admin=false;
  await reread('Recount again',async()=>await reports()===1);
  assert.deepEqual(await work(),noted,'a note that can no longer be read stays');
  const page=await (await source()).details(space,{id:ids.story,key:'X'},'worklog',null,{projectKey:'PRODUCT'});
  assert.deepEqual(page.items.map(item=>item.id),[interval.id,helperInterval.id]);
});

test('disconnecting notices a ClickUp task created between two parts of the check',async t=>{
  const setupResult=await clickUpSetup(t),{f,remote,action,selection}=setupResult;
  await transfer(setupResult);
  await settled(setupResult);
  const control=(operation:string)=>f.request(f.admin,action+'/control','POST',{...selection,operation});
  await response(await control('pause'),200);
  remote.state.budget=4;
  await rejected(await control('disconnect'),409,'PROJECT_CUTOVER_PARTIAL');
  remote.state.budget=undefined;
  const now=String(Date.now());
  remote.state.added.push(task('86a1b2c4z',0,{name:'Count the returns',date_created:now,date_updated:now}));
  await rejected(await control('disconnect'),409,'PROJECT_CUTOVER_MISMATCH');
  remote.state.added.pop();
  await response(await control('disconnect'),200);
});

const replaced:Record<string,(state:ClickUpSetup['remote']['state'])=>void>={
  'deleted':state=>{state.edits.set(ids.other,{space:{id:'999'}});},
  'moved in with an old date':state=>{state.added.push(task('86a1b2c4z',10_000,{name:'Count the returns'}));},
  'replaced by one with an old date':state=>{
    state.edits.set(ids.other,{space:{id:'999'}});
    state.added.push(task('86a1b2c4z',500,{name:'Count the returns'}));
  },
};
for (const [name,change] of Object.entries(replaced)) for (const interruptions of [0,1,2])
  test(`a ClickUp task ${name} stops the disconnect after ${interruptions} interruptions of the check`,async t=>{
    const setupResult=await clickUpSetup(t),{f,remote,action,selection}=setupResult;
    await transfer(setupResult);
    await settled(setupResult);
    const control=(operation:string)=>f.request(f.admin,action+'/control','POST',{...selection,operation});
    await response(await control('pause'),200);
    for (let attempt=1;attempt<=interruptions;attempt++) {
      remote.state.budget=3+attempt*2;
      const reply=await control('disconnect');
      assert.ok([409,503].includes(reply.status),'interrupted: '+reply.status+' '+await reply.text());
      assert.equal((await f.db.pool.query('SELECT FROM peer_project_cutover_pages')).rowCount!>0,true);
    }
    remote.state.budget=undefined;
    change(remote.state);
    await rejected(await control('disconnect'),409,'PROJECT_CUTOVER_MISMATCH');
  });
