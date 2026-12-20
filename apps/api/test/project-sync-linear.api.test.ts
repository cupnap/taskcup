import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {text as readText} from 'node:stream/consumers';
import {documentReferences,type ProjectSyncMapping,type ProjectSyncPreview,type ProjectSyncStatus,type RichDocument} from '@taskcup/shared';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {connectLinearProjectSource} from '../src/modules/peer-sync/providers/linear-project';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {linearFixture,served,states,team,token} from './fixtures/project-source-linear';

const docs='https://linear.app/developers/';
const workspace='https://linear.app/acme';
const start={page:null,watermark:null},context={projectKey:team.key};

async function connect(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const remote=await linearFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:workspace,provider:'linear',version:1,available:true,oauthPeerId:null};
  const source=await connectLinearProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal);
  return {source,remote};
}

async function transfer(t:TestContext) {
  withWebhookEnv(t);
  const remote=await linearFixture(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {rows:[member]}=await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.member.id]);
  remote.state.alice.email=member!.email;
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'linear',name:'Acme Linear',baseUrl:workspace}),201);
  const base=sites+'/'+site.id;
  const settings={version:0,enabled:false,actorId:null,syncComments:true,syncAttachments:true,syncWorklogs:false,statuses:[]};
  const path=base+'/project-sync',selection={remoteProject:team.id};
  await response(await f.request(f.admin,base+'/sync','PUT',{...settings,credential:{kind:'token',token}}),200);
  const passRow=async()=>(await f.db.pool.query<{phase:string;state:string;lease:string|null;remaining:number;last_problem:string|null;site_id:string}>(
    `SELECT phase,state,lease,last_problem,site_id,extract(epoch FROM ready_at-clock_timestamp())::float8 AS remaining
     FROM peer_project_passes WHERE source_site_id=$1`,[site.id])).rows[0];
  const wake=()=>f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[site.id]);
  const idle=()=>until(async()=>{
    const pass=await passRow();
    assert.notEqual(pass?.state,'failed','worker stopped with '+pass?.last_problem);
    return pass?.phase==='changes' && pass.state==='running' && !pass.lease && pass.remaining>10?pass:undefined;
  },'the Linear transfer did not reach catch-up',30_000);
  const begin=async()=>{
    const preview=await response<ProjectSyncPreview>(await f.request(f.admin,path+'/preview','POST',selection),200);
    const mapping:ProjectSyncMapping={statuses:{},types:{},priorities:{},people:{}};
    for (const kind of ['statuses','types','priorities','people'] as const) {
      for (const value of preview.options[kind]) {
        const match=value.suggested??preview.targets[kind].find(entry=>entry.name.toLowerCase()===value.name.toLowerCase())?.id;
        if (match) mapping[kind][value.id]=match;
      }
    }
    const started=await response<ProjectSyncStatus>(await f.request(f.admin,path+'/start','POST',{...selection,confirmUnrestricted:true,mapping}),200);
    return {preview,started};
  };
  return {f,remote,site,base,settings,path,selection,passRow,wake,idle,begin};
}

const localIssues=(f:Awaited<ReturnType<typeof transfer>>['f'],site:string)=>f.db.pool.query<{key:string;title:string;parent:string|null;
  category:string;labels:string[];author:string;comments:number;files:string[]}>(`
  SELECT b.remote_key AS key,i.title,pb.remote_key AS parent,s.category,i.labels,i.author_id AS author,
    (SELECT count(*)::int FROM issue_comments c WHERE c.issue_id=i.id) AS comments,
    ARRAY(SELECT a.name FROM issue_attachments a WHERE a.issue_id=i.id ORDER BY a.name)::text[] AS files
  FROM peer_sync_bindings b JOIN peer_project_passes p ON p.site_id=b.site_id AND p.source_site_id=$1 JOIN issues i ON i.id=b.issue_id
  JOIN issue_statuses s ON s.id=i.status_id LEFT JOIN peer_sync_bindings pb ON pb.issue_id=i.parent_id AND pb.site_id=b.site_id
  ORDER BY b.remote_key`,[site]);

test(docs+'graphql and '+docs+'pagination implement the Linear project source contract',async t=>{
  const {source,remote}=await connect(t);
  assert.deepEqual((await source.projects(null)).items,[team]);
  const environment=await source.environment!(team);
  assert.deepEqual(environment.statuses,[{id:'state-backlog',name:'Backlog',category:'todo'},
    {id:'state-progress',name:'In Progress',category:'in-progress'},{id:'state-done',name:'Done',category:'done'}]);
  assert.deepEqual(environment.types?.map(type=>[type.id,type.level]),[['issue','standard'],['sub-issue','subtask']]);
  assert.deepEqual(environment.fields?.map(field=>field.service),['estimate','sprint']);
  assert.deepEqual(environment.sprints?.map(s=>[s.id,s.name,s.state]),[[remote.cycle.id,'Cycle 7','active']]);
  assert.deepEqual(environment.components?.map(c=>[c.id,c.archived]),[[remote.roadmap.id,false]]);
  assert.deepEqual(environment.versions?.map(v=>[v.id,v.name,v.released,v.releaseDate]),[[remote.milestone.id,'Gates / Beta',false,'2025-02-01']]);

  const first=await source.issues(team,start,{...context,environment});
  assert.deepEqual(first.items.map(issue=>issue.key),['DOCK-1','DOCK-2']);
  assert.equal(first.watermark,String(Date.parse(served)));
  assert.ok(first.next);
  const [epic,child]=first.items;
  if (epic?.availability!=='available' || child?.availability!=='available') throw Error('issues must be available');
  assert.deepEqual([epic.type.id,epic.priority,epic.labels,epic.comments,epic.attachments,epic.worklogs],['issue',{id:'2',name:'High'},['gates','hardware'],1,2,0]);
  assert.deepEqual(epic.links,[{type:{id:'blocks',name:'blocks'},inward:false,other:{id:'issue-3',key:'DOCK-3'}}]);
  assert.deepEqual(epic.assignee,{id:'user-bob',name:'Bob Stone',active:false,email:'bob@example.test'});
  assert.deepEqual(epic.environment,{fields:{estimate:3},sprints:[remote.cycle.id],components:[remote.roadmap.id],fixVersions:[remote.milestone.id]});
  assert.match(epic.description.text,/gate/u);
  assert.deepEqual([child.type.id,child.parent,child.priority],['sub-issue',{id:'issue-1',key:'DOCK-1'},null]);

  const second=await source.issues(team,{page:first.next,watermark:first.watermark},{...context,environment});
  assert.equal(second.next,null);
  const [done,nested]=second.items;
  if (done?.availability!=='available' || nested?.availability!=='available') throw Error('issues must be available');
  assert.deepEqual(done.links,[{type:{id:'blocks',name:'blocks'},inward:true,other:{id:'issue-1',key:'DOCK-1'}}]);
  assert.deepEqual(nested.parent,{id:'issue-1',key:'DOCK-1'},'a nested sub-issue moves under its topmost ancestor');
  assert.deepEqual(nested.links,[{type:{id:'parent',name:'relates'},inward:false,other:{id:'issue-2',key:'DOCK-2'}}]);

  await source.changes(team,{page:null,watermark:second.watermark},context);
  const since=new Date(Date.parse(served)-5*60_000).toISOString();
  assert.match(JSON.stringify(remote.state.issueFilters.at(-1)),new RegExp('"updatedAt":\\{"gte":"'+since.replace(/[.]/gu,'\\.')+'"\\}','u'));

  const comments=await source.details(team,{id:'issue-1',key:'DOCK-1'},'comment',null,context);
  assert.deepEqual(comments.items.map(c=>[c.kind,c.id,c.author?.id]),[['comment','comment-1','user-alice']]);
  const files=await source.details(team,{id:'issue-1',key:'DOCK-1'},'attachment',null,context);
  assert.deepEqual(files.items.map(f=>f.kind==='attachment' && [f.id,f.name,f.size,f.mediaType]),[['attachment-file','manifest.txt',5,'text/plain']]);
  assert.deepEqual(files.links,[{id:'attachment-link',title:'Pull request #42',url:'https://github.com/acme/docks/pull/42',summary:'Open by Alice Rowe'}]);
  assert.deepEqual(files.problems,[]);
  assert.equal(await readText(await source.attachment(team,{id:'issue-1',key:'DOCK-1'},'attachment-file',5)),'cargo');
  assert.deepEqual((await source.people(team,null)).items.map(p=>p.id),['user-alice','user-bob']);
  assert.deepEqual([...await source.cutoverIssueIds!(team)].sort(),['issue-1','issue-2','issue-3','issue-4']);
  await assert.rejects(source.readIssue!(team,{id:'issue-missing',key:'DOCK-99'},context),e=>e instanceof SourceFailure && e.reason==='unavailable');
  assert.ok(remote.state.authorization.every(value=>value===token),'a personal API key is sent without a scheme');
  assert.ok(remote.state.uploadAuthorization.every(value=>value===token));
});

test(docs+'rate-limiting and authentication failures surface as source failures',async t=>{
  const {source,remote}=await connect(t);
  const first=await source.issues(team,start,context);
  const continuation={page:first.next,watermark:first.watermark};
  remote.state.mode='ratelimited';
  await assert.rejects(source.issues(team,continuation,context),e=>e instanceof SourceFailure && e.reason==='retry' && e.retryAfterMs===17_000);
  for (const mode of ['unauthorized','authentication-error'] as const) {
    remote.state.mode=mode;
    await assert.rejects(source.issues(team,continuation,context),e=>e instanceof SourceFailure && e.reason==='authorization');
  }
  remote.state.mode='ok';
  assert.deepEqual((await source.issues(team,continuation,context)).items.map(issue=>issue.key),['DOCK-3','DOCK-4']);
  await assert.rejects(source.issues(team,{page:'{"after":"x"}',watermark:null},context),e=>e instanceof SourceFailure && e.reason==='invalid-cursor');
});

test('a Linear team transfers whole: hierarchy, statuses, people, comments and files',async t=>{
  const {f,remote,site,idle,begin}=await transfer(t);
  const {preview}=await begin();
  assert.equal(preview.project.key,team.key);
  assert.equal(preview.counts.issues,4);
  assert.equal(preview.options.people.find(p=>p.id==='user-alice')?.suggested,f.member.id,'people match by email before the start');
  assert.deepEqual(preview.options.statuses.map(s=>s.name).sort(),states.map(s=>s.name).sort());
  assert.deepEqual(preview.options.types.map(type=>type.id).sort(),['issue','sub-issue']);
  await idle();
  await until(async()=>{
    const {rows}=await localIssues(f,site.id);
    return rows.find(r=>r.key==='DOCK-1')?.files.length?rows:undefined;
  },'the uploaded file did not arrive',30_000);
  const {rows}=await localIssues(f,site.id);
  assert.deepEqual(rows.map(r=>[r.key,r.parent,r.category]),[
    ['DOCK-1',null,'in_progress'],['DOCK-2','DOCK-1','todo'],['DOCK-3',null,'done'],['DOCK-4','DOCK-1','todo']]);
  const epic=rows.find(r=>r.key==='DOCK-1')!;
  assert.deepEqual([epic.labels,epic.author,epic.comments,epic.files],[['gates','hardware'],f.member.id,1,['manifest.txt']]);
  const {rows:links}=await f.db.pool.query<{kind:string;source:string;target:string}>(`SELECT l.kind,sb.remote_key AS source,tb.remote_key AS target
    FROM issue_links l JOIN peer_sync_bindings sb ON sb.issue_id=l.source_id JOIN peer_sync_bindings tb ON tb.issue_id=l.target_id
    JOIN peer_project_passes p ON p.site_id=sb.site_id AND p.site_id=tb.site_id WHERE p.source_site_id=$1 ORDER BY l.kind`,[site.id]);
  assert.deepEqual(links.map(l=>[l.kind,...l.kind==='relates'?[l.source,l.target].sort():[l.source,l.target]]),
    [['blocks','DOCK-1','DOCK-3'],['relates','DOCK-2','DOCK-4']],'relations and the nested parent survive as links');
  const status=await response<ProjectSyncStatus>(await f.request(f.admin,
    `/projects/${f.main.id}/peer-sites/${site.id}/project-sync/status?remoteProject=${team.id}`),200);
  assert.ok(!status.pass?.problems.some(p=>p.reason==='link-attachment'));
  const {rows:web}=await f.db.pool.query<{key:string;object:object}>(`SELECT b.remote_key AS key,l.data->'object' AS object FROM issue_remote_links l
    JOIN peer_sync_bindings b ON b.issue_id=l.issue_id JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1`,[site.id]);
  assert.deepEqual(web,[{key:'DOCK-1',object:{title:'Pull request #42',url:'https://github.com/acme/docks/pull/42',summary:'Open by Alice Rowe'}}],
    'a link attachment becomes a web link of the issue');
  assert.ok(remote.state.uploadAuthorization.length>0);
});

test('Linear sub-issues of any depth keep their place: under the top issue with a link to the direct parent',async t=>{
  const {f,remote,site,idle,begin}=await transfer(t);
  const sample=remote.state.nodes.get('issue-4')!;
  const add=(number:number,parent:string,fields:Partial<typeof sample>={})=>remote.state.nodes.set('issue-'+number,
    {...sample,id:'issue-'+number,identifier:'DOCK-'+number,title:'Level check '+number,parent,...fields});
  for (let number=5;number<=9;number++) add(number,'issue-'+(number-1));
  add(20,'issue-3',{trashed:true});
  add(21,'issue-20');
  // Sub-issues may live in another team than their parent; that team is a separate project.
  add(30,'issue-3',{identifier:'YARD-7',teamId:'7a5d2c1b-team-yard',parent:null});
  add(31,'issue-30');
  add(32,'issue-31');
  await begin();
  await idle();
  const {rows}=await localIssues(f,site.id);
  const parents=Object.fromEntries(rows.map(row=>[row.key,row.parent]));
  assert.deepEqual(parents,{'DOCK-1':null,'DOCK-2':'DOCK-1','DOCK-3':null,...Object.fromEntries([4,5,6,7,8,9].map(number=>['DOCK-'+number,'DOCK-1'])),
    'DOCK-21':'DOCK-3','DOCK-31':null,'DOCK-32':'DOCK-31'});
  const links=await until(async()=>{
    const {rows}=await f.db.pool.query<{pair:string}>(`SELECT sb.remote_key||' '||tb.remote_key AS pair FROM issue_links l
      JOIN peer_sync_bindings sb ON sb.issue_id=l.source_id JOIN peer_sync_bindings tb ON tb.issue_id=l.target_id AND tb.site_id=sb.site_id
      JOIN peer_project_passes p ON p.site_id=sb.site_id WHERE p.source_site_id=$1 AND l.kind='relates' ORDER BY sb.remote_key`,[site.id]);
    return rows.length===6?rows:undefined;
  },'every nested sub-issue must be linked to its direct parent',20_000);
  assert.deepEqual(links.map(link=>link.pair.split(' ').sort().join(' ')),[4,5,6,7,8,9].map(number=>'DOCK-'+(number===4?2:number-1)+' DOCK-'+number));
  const {rows:reports}=await f.db.pool.query<{reason:string;keys:string[]}>(`SELECT r.reason,array_agg(r.remote_issue_key ORDER BY r.remote_issue_key) AS keys
    FROM peer_project_reports r JOIN peer_project_passes p ON p.site_id=r.site_id WHERE p.source_site_id=$1
    AND r.reason IN ('nested-subtask','external-parent','missing-parent','unknown-node') GROUP BY r.reason ORDER BY r.reason`,[site.id]);
  assert.deepEqual(reports,[{reason:'external-parent',keys:['DOCK-31']},{reason:'nested-subtask',keys:[4,5,6,7,8,9].map(number=>'DOCK-'+number)}]);
  const {rows:web}=await f.db.pool.query<{key:string;link:object}>(`SELECT b.remote_key AS key,l.data->'object' AS link FROM issue_remote_links l
    JOIN peer_sync_bindings b ON b.issue_id=l.issue_id WHERE l.data->>'relationship'='Parent'`);
  assert.deepEqual(web,[{key:'DOCK-31',link:{title:'YARD-7',url:workspace+'/issue/YARD-7'}}],'a parent in another team stays reachable');
});

test('Linear sub-issues whose parents form a loop arrive on their own and are reported',async t=>{
  const {f,remote,site,idle,begin}=await transfer(t);
  const sample=remote.state.nodes.get('issue-4')!;
  for (const [number,parent] of [[5,7],[6,5],[7,6],[8,6]])
    remote.state.nodes.set('issue-'+number,{...sample,id:'issue-'+number,identifier:'DOCK-'+number,title:'Level check '+number,parent:'issue-'+parent});
  await begin();
  await idle();
  const parents=Object.fromEntries((await localIssues(f,site.id)).rows.map(row=>[row.key,row.parent]));
  assert.deepEqual(parents,{'DOCK-1':null,'DOCK-2':'DOCK-1','DOCK-3':null,'DOCK-4':'DOCK-1','DOCK-5':null,'DOCK-6':null,'DOCK-7':null,'DOCK-8':'DOCK-6'});
  const {rows}=await f.db.pool.query<{key:string}>(`SELECT r.remote_issue_key AS key FROM peer_project_reports r
    JOIN peer_project_passes p ON p.site_id=r.site_id WHERE p.source_site_id=$1 AND r.reason='parent-loop' ORDER BY key`,[site.id]);
  assert.deepEqual(rows.map(row=>row.key),['DOCK-5','DOCK-6','DOCK-7']);
});

test(docs+'file-storage-authentication: files dropped into a description or a comment move with the issue',async t=>{
  const {f,remote,site,idle,begin}=await transfer(t);
  // The editor stores a dropped file as a Markdown image or link to uploads.linear.app; it is not an Attachment entity.
  const screenshot=remote.uploads+'/acme/9a2c41d7/1f0e77b2/dock-gate.png',sheet=remote.uploads+'/acme/9a2c41d7/2b6d10e9/schedule.csv';
  remote.state.nodes.get('issue-3')!.description='Gate before calibration:\n\n![dock-gate.png]('+screenshot+')';
  remote.state.nodes.get('issue-2')!.comments.push({id:'comment-sheet',body:'Updated [schedule.csv]('+sheet+')',
    createdAt:'2025-01-11T10:00:00.000Z',updatedAt:'2025-01-11T10:00:00.000Z'});
  await begin();
  await idle();
  const files=async()=>(await f.db.pool.query<{key:string;id:string;name:string;size:string}>(`SELECT b.remote_key AS key,a.id,a.name,a.size::text AS size
    FROM issue_attachments a JOIN peer_sync_bindings b ON b.issue_id=a.issue_id JOIN peer_project_passes p ON p.site_id=b.site_id
    WHERE p.source_site_id=$1 AND b.remote_key IN ('DOCK-2','DOCK-3') ORDER BY b.remote_key`,[site.id])).rows;
  await until(async()=>(await files()).length===2 || undefined,'files embedded in Linear text did not arrive',30_000);
  const [sheetFile,screenshotFile]=await files();
  assert.deepEqual([sheetFile?.key,sheetFile?.name,screenshotFile?.key,screenshotFile?.name,screenshotFile?.size],
    ['DOCK-2','schedule.csv','DOCK-3','dock-gate.png',String(remote.pixel.length)]);
  const documents=async()=>(await f.db.pool.query<{key:string;doc:RichDocument|null;comment:RichDocument|null}>(`SELECT b.remote_key AS key,i.description_doc AS doc,
    (SELECT c.body_doc FROM issue_comments c WHERE c.issue_id=i.id ORDER BY c.created_at DESC LIMIT 1) AS comment
    FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id JOIN peer_project_passes p ON p.site_id=b.site_id
    WHERE p.source_site_id=$1 AND b.remote_key IN ('DOCK-2','DOCK-3') ORDER BY b.remote_key`,[site.id])).rows;
  await until(async()=>{
    const [dock2,dock3]=await documents();
    return dock3?.doc && documentReferences(dock3.doc).mediaIds.includes(screenshotFile!.id) && JSON.stringify(dock2?.comment).includes(sheetFile!.id) || undefined;
  },'the text must point to the transferred files, not to uploads.linear.app',30_000);
  assert.ok(!JSON.stringify(await documents()).includes(remote.uploads),'no address that needs a Linear login stays in Taskcup');
});

test('catch-up applies Linear edits made after the transfer',async t=>{
  const {f,remote,site,idle,wake,begin}=await transfer(t);
  await begin();
  await idle();
  const issue=remote.state.nodes.get('issue-3')!;
  issue.title='Align schedules with the night shift';
  issue.updatedAt='2025-01-06T09:20:00.000Z';
  issue.comments.push({id:'comment-late',body:'Night shift confirmed.',createdAt:issue.updatedAt,updatedAt:issue.updatedAt});
  await wake();
  await until(async()=>{
    const {rows}=await localIssues(f,site.id);
    const row=rows.find(r=>r.key==='DOCK-3');
    return row?.title===issue.title && row.comments===1?row:undefined;
  },'catch-up did not apply the Linear edit',30_000);
  const filter=JSON.stringify(remote.state.issueFilters.at(-1));
  assert.match(filter,/"comments":\{"some":\{"updatedAt"/u,'comment edits wake their issue');
  assert.match(filter,/"team":\{"id":\{"eq":"0f3c4a8e-team-dock"\}\}/u);
});

test(docs+'rate-limiting: a 429 with Retry-After postpones the transfer without failing it',async t=>{
  const {remote,idle,wake,passRow,begin}=await transfer(t);
  await begin();
  await idle();
  remote.state.mode='ratelimited';
  await wake();
  const postponed=await until(async()=>{
    const pass=await passRow();
    return pass?.last_problem==='retry' && !pass.lease?pass:undefined;
  },'the rate limit was not recorded',20_000);
  assert.equal(postponed.state,'running');
  assert.ok(postponed.remaining>10,'the worker honours Retry-After: 17');
  remote.state.mode='ok';
  await wake();
  await idle();
});

test('without access to Linear the transfer asks to reconnect and pair synchronization stays unavailable',async t=>{
  const {f,remote,base,settings,path,selection,idle,wake,passRow,begin}=await transfer(t);
  const code=async(res:Response)=>((await res.json()) as {error:{code:string}}).error.code;
  const pair=await f.request(f.admin,base+'/sync','PUT',{...settings,version:1,enabled:true,actorId:f.admin.id,credential:{kind:'token',token}});
  assert.deepEqual([pair.status,await code(pair)],[409,'PEER_SYNC_PAIRS_UNSUPPORTED']);
  const oauth=await f.request(f.admin,base+'/sync','PUT',{...settings,version:1,credential:{kind:'jira-oauth',clientId:'linear-app',clientSecret:'fixture-secret'}});
  assert.equal(oauth.status,400);
  await response(await f.request(f.admin,base+'/sync','PUT',{...settings,version:1,credential:{kind:'token',token:'lin_api_revoked'}}),200);
  const denied=await f.request(f.admin,path+'/preview','POST',selection);
  assert.deepEqual([denied.status,await code(denied)],[409,'PROJECT_SOURCE_AUTHORIZATION']);
  await response(await f.request(f.admin,base+'/sync','PUT',{...settings,version:2,credential:{kind:'token',token}}),200);
  await begin();
  await idle();
  remote.state.mode='unauthorized';
  await wake();
  await until(async()=>(await passRow())?.state==='authorization'||undefined,'a revoked key must stop the pass for reconnection',20_000);
});
