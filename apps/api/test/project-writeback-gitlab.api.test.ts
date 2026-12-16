import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {connectGitLabProjectSource} from '../src/modules/peer-sync/providers/gitlab-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {gitlabDocs,gitlabProjectFixture,sourceProject} from './fixtures/project-source-gitlab';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';
import {described} from './fixtures/source-description';

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const {base,state}=await gitlabProjectFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:base,provider:'gitlab',version:1,available:true,oauthPeerId:null};
  const source=await connectGitLabProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token:'gitlab-read-api'},new AbortController().signal);
  return {source,state};
}
const rejects=(promise:Promise<unknown>,reason:SourceFailure['reason'],detail?:number|string)=>
  assert.rejects(promise,error=>error instanceof SourceFailure && error.reason===reason && (typeof detail!=='number' || error.retryAfterMs===detail),
    typeof detail==='string'?detail:undefined);
const issue={id:'502',key:'WAREHOUSE-2'};
const context={projectKey:sourceProject.key};

test(gitlabDocs+'issues/#edit-an-issue receives the title, the Markdown description and the due date',async t=>{
  const {source,state}=await setup(t);
  assert.equal(source.capabilities.writeBack,'source');
  assert.deepEqual(source.capabilities.writableFields,['title','description','dueDate']);
  await source.writeBack!(sourceProject,issue,{title:'Взвесить возвраты до пятницы',
    description:described('Сверить **накладные**\n\n- [ ] пломбы'),dueDate:'2025-02-14'});
  assert.deepEqual(state.writes,[{path:'/projects/7/issues/2',
    body:{title:'Взвесить возвраты до пятницы',description:'Сверить **накладные**\n\n- [ ] пломбы',due_date:'2025-02-14'}}]);
  const written=await source.readIssue!(sourceProject,issue,context);
  assert.ok(written.availability==='available');
  assert.equal(written.title,'Взвесить возвраты до пятницы');
  assert.equal(written.description.pairText,'Сверить **накладные**\n\n- [ ] пломбы');
  assert.equal(written.dueDate,'2025-02-14');
  await source.writeBack!(sourceProject,issue,{dueDate:null});
  assert.deepEqual(state.writes.at(-1)?.body,{due_date:null},'fields that did not change are not sent');
  const cleared=await source.readIssue!(sourceProject,issue,context);
  assert.ok(cleared.availability==='available');
  assert.equal(cleared.dueDate,null);
});

test(gitlabDocs+'personal_access_tokens/ scopes and the project role decide whether writes are allowed',async t=>{
  const {source,state}=await setup(t);
  await source.checkWriteAccess!(sourceProject);
  state.scopes=['read_api','read_user'];
  await rejects(source.checkWriteAccess!(sourceProject),'write-denied');
  state.scopes=null;
  await source.checkWriteAccess!(sourceProject);
  state.access={project:10,group:null};
  await rejects(source.checkWriteAccess!(sourceProject),'write-denied','a Guest edits only the issues it authored');
  state.access={project:10,group:15};
  await source.checkWriteAccess!(sourceProject);
  state.access={project:null,group:null};
  await source.checkWriteAccess!(sourceProject);
  state.archived=true;
  await rejects(source.checkWriteAccess!(sourceProject),'write-denied','an archived project is read-only');
  state.archived=false;
  state.writeReply={status:403,body:{message:'403 Forbidden'}};
  await rejects(source.writeBack!(sourceProject,issue,{title:'Без права записи'}),'write-denied');
  state.writeReply={status:401,body:{message:'401 Unauthorized'}};
  await rejects(source.writeBack!(sourceProject,issue,{title:'Отозванный токен'}),'authorization');
  state.writeReply={status:400,body:{message:{title:['is too long (maximum is 255 characters)']}}};
  await rejects(source.writeBack!(sourceProject,issue,{title:'x'.repeat(300)}),'invalid-response');
  state.writeReply=undefined;
  await rejects(source.writeBack!(sourceProject,{id:'599',key:'WAREHOUSE-99'},{title:'Удалённая задача'}),'unavailable');
  assert.deepEqual(state.writes,[]);
});

test(gitlabDocs+'rest/troubleshooting/ rate limits apply to writes',async t=>{
  const {source,state}=await setup(t);
  state.writeReply={status:429,body:{message:'Retry later'},headers:{'Retry-After':'17'}};
  await rejects(source.writeBack!(sourceProject,issue,{title:'Позже'}),'retry',17_000);
  state.writeReply={status:503,body:{message:'Service Unavailable'}};
  await rejects(source.writeBack!(sourceProject,issue,{title:'Позже'}),'retry');
  assert.deepEqual(state.writes,[]);
});

// https://docs.gitlab.com/api/issues/#move-an-issue closes the original issue in its project and sets moved_to_id;
// the issue now lives in another project, so this project's copy is no longer written.
test(gitlabDocs+'issues/#move-an-issue makes the moved original unavailable instead of a writable copy',async t=>{
  const {source,state}=await setup(t);
  const row=state.issues.find(entry=>entry.iid===2)!;
  Object.assign(row,{state:'closed',closed_at:row.updated_at,moved_to_id:9001});
  assert.equal((await source.readIssue!(sourceProject,issue,context)).availability,'unavailable');
});
