import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncPreview,ProjectSyncStatus} from '@taskcup/shared';
import {githubEndpoint} from '../src/modules/peer-sync/providers/github-http';
import {githubFixture,planner,project,served,token} from './fixtures/project-source-github';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const remote=await githubFixture(t);
  t.mock.method(githubEndpoint,'api',()=>remote.api);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',
    {provider:'github',name:'Warehouse on GitHub',baseUrl:'https://github.example'}),201);
  const sync=sites+'/'+site.id+'/sync';
  const settings={version:0,enabled:false,actorId:null,syncComments:true,syncAttachments:true,statuses:[]};
  await response(await f.request(f.admin,sync,'PUT',{...settings,credential:{kind:'token',token}}),200);
  const path=sites+'/'+site.id+'/project-sync',selection={remoteProject:project.id};
  const passRow=async()=>(await f.db.pool.query<{phase:string;state:string;lease:string|null;remaining:number;last_problem:string|null}>(
    `SELECT phase,state,lease,last_problem,extract(epoch FROM ready_at-clock_timestamp())::float8 AS remaining
     FROM peer_project_passes WHERE source_site_id=$1`,[site.id])).rows[0];
  const idle=()=>until(async()=>{
    const pass=await passRow();
    assert.notEqual(pass?.state,'failed','worker stopped with '+pass?.last_problem);
    return pass?.phase==='changes' && pass.state==='running' && !pass.lease && pass.remaining>10?pass:undefined;
  },'GitHub transfer did not finish its catch-up',30_000);
  const wake=()=>f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[site.id]);
  return {f,remote,site,sync,settings,path,selection,idle,wake};
}

async function transfer(t:TestContext) {
  const context=await setup(t);
  const {f,path,selection}=context;
  const projects=await response<{items:{id:string;key:string;name:string}[]}>(await f.request(f.admin,path+'/projects'),200);
  assert.deepEqual(projects.items,[project]);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,path+'/preview','POST',selection),200);
  assert.deepEqual([preview.counts.issues,preview.counts.comments,preview.counts.attachments,preview.counts.worklogs],[4,2,0,0]);
  assert.equal(preview.createClassifications,true);
  assert.deepEqual(preview.options.people.map(person=>person.id).sort(),['5101','5102']);
  const mapping={types:{},statuses:{},priorities:{},people:{[String(planner.id)]:f.member.id}};
  const started=await response<ProjectSyncStatus>(await f.request(f.admin,path+'/start','POST',{...selection,confirmUnrestricted:true,mapping}),200);
  await context.idle();
  return {...context,projectId:started.pass!.projectId};
}

test('a GitHub repository becomes a Taskcup project with epics, sub-issues, comments, labels and milestones',async t=>{
  const {f,projectId}=await transfer(t);
  const {rows:[local]}=await f.db.pool.query('SELECT key FROM projects WHERE id=$1',[projectId]);
  assert.equal(local?.key,project.key);
  const {rows}=await f.db.pool.query(`SELECT i.number,c.level,p.number AS parent,s.category,i.labels,i.author_id=$2 AS mapped
    FROM issues i JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id
    JOIN issue_statuses s ON s.id=i.status_id LEFT JOIN issues p ON p.id=i.parent_id WHERE i.project_id=$1 ORDER BY i.number`,[projectId,f.member.id]);
  assert.deepEqual(rows,[
    {number:1,level:'epic',parent:null,category:'todo',labels:['stock'],mapped:true},
    {number:2,level:'standard',parent:1,category:'todo',labels:[],mapped:true},
    {number:3,level:'subtask',parent:2,category:'done',labels:[],mapped:true},
    {number:5,level:'standard',parent:null,category:'done',labels:[],mapped:true},
  ]);
  const {rows:comments}=await f.db.pool.query(`SELECT c.body FROM issue_comments c JOIN issues i ON i.id=c.issue_id
    WHERE i.project_id=$1 AND i.number=2 ORDER BY c.created_at,c.id`,[projectId]);
  assert.equal(comments.length,2);
  const {rows:releases}=await f.db.pool.query(`SELECT i.number,v.name FROM release_versions v JOIN release_issue_versions m ON m.version_id=v.id
    JOIN issues i ON i.id=m.issue_id WHERE i.project_id=$1 AND m.field='fixVersions' ORDER BY i.number`,[projectId]);
  assert.deepEqual(releases,[{number:1,name:'Зимняя поставка'},{number:2,name:'Зимняя поставка'}]);
});

test('changes made on GitHub after the transfer reach Taskcup in the next window',async t=>{
  const {f,remote,projectId,wake,idle}=await transfer(t);
  const draft=remote.state.drafts.find(row=>row.number===5)!;
  draft.title='Списать брак повторно';
  draft.state='open';
  draft.reason='reopened';
  draft.updated='2025-01-18T15:35:00Z';
  remote.state.drafts.push({number:6,title:'Новая поставка',body:'Принять *утром*',parent:1,updated:'2025-01-18T15:36:00Z'});
  const before=remote.state.requests.length;
  await wake();
  await until(async()=>{
    const {rows}=await f.db.pool.query<{number:number;title:string;category:string;parent:number|null}>(`SELECT i.number,i.title,s.category,p.number AS parent
      FROM issues i JOIN issue_statuses s ON s.id=i.status_id LEFT JOIN issues p ON p.id=i.parent_id
      WHERE i.project_id=$1 AND i.number IN (5,6) ORDER BY i.number`,[projectId]);
    return rows.length===2 && rows[0]?.title===draft.title?rows:undefined;
  },'GitHub changes did not arrive',30_000).then(rows=>assert.deepEqual(rows,[
    {number:5,title:'Списать брак повторно',category:'todo',parent:null},{number:6,title:'Новая поставка',category:'todo',parent:1},
  ]));
  const windows=remote.state.requests.slice(before).filter(r=>r.path.endsWith('/issues')).map(r=>r.query.get('since'));
  assert.ok(windows.includes(new Date(Date.parse(served)-120_000).toISOString().replace('.000Z','Z')),
    'catch-up reads from the previous window on the GitHub clock: '+windows.join(', '));
  await idle();
});

test('GitHub without access is reported before a transfer and pair synchronization stays off',async t=>{
  const {f,remote,path,selection,sync,settings}=await setup(t);
  remote.state.reply={status:401,body:{message:'Bad credentials'}};
  const revoked=await f.request(f.admin,path+'/preview','POST',selection);
  assert.equal(revoked.status,409);
  assert.equal((await revoked.json()).error.code,'PROJECT_SOURCE_AUTHORIZATION');
  remote.state.reply=undefined;
  remote.state.hiddenRepository=true;
  const hidden=await f.request(f.admin,path+'/preview','POST',selection);
  assert.equal(hidden.status,503);
  assert.equal((await hidden.json()).error.code,'PROJECT_SOURCE_UNAVAILABLE');
  const {rows:[account]}=await f.db.pool.query<{id:string}>(`INSERT INTO users(name,email,service_account) VALUES('GitHub writer',$1,true) RETURNING id`,
    [randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,account!.id]);
  const pair=await f.request(f.admin,sync,'PUT',{...settings,version:1,enabled:true,actorId:account!.id});
  assert.equal(pair.status,409);
  assert.equal((await pair.json()).error.code,'PEER_SYNC_PAIRS_UNSUPPORTED');
  const oauth=await f.request(f.admin,sync,'PUT',{...settings,version:1,credential:{kind:'jira-oauth',clientId:'warehouse-app',clientSecret:'fixture-secret'}});
  assert.equal(oauth.status,400);
});
