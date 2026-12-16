import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {connectGitHubProjectSource} from '../src/modules/peer-sync/providers/github-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {githubFixture,owner,name,project,token} from './fixtures/project-source-github';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';
import {described} from './fixtures/source-description';

const docs='https://docs.github.com/en/rest/';
async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const remote=await githubFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:remote.api,provider:'github',version:1,available:true,oauthPeerId:null};
  const source=await connectGitHubProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal);
  return {source,...remote};
}
const rejects=(promise:Promise<unknown>,reason:SourceFailure['reason'],detail?:number|string)=>
  assert.rejects(promise,error=>error instanceof SourceFailure && error.reason===reason && (typeof detail!=='number' || error.retryAfterMs===detail),
    typeof detail==='string'?detail:undefined);
const issue={id:'2',key:'WAREHOUSE-2'};

test(docs+'issues/issues#update-an-issue receives the title and the Markdown body',async t=>{
  const {source,state}=await setup(t);
  assert.equal(source.capabilities.writeBack,'source');
  assert.deepEqual(source.capabilities.writableFields,['title','description']);
  await source.writeBack!(project,issue,{title:'Пересчитать остатки к пятнице',
    description:described('Сверить **накладные**\n\n- [ ] пломбы')});
  assert.deepEqual(state.writes,[{method:'PATCH',path:'/repos/'+owner+'/'+name+'/issues/2',
    body:{title:'Пересчитать остатки к пятнице',body:'Сверить **накладные**\n\n- [ ] пломбы'}}]);
  const written=await source.readIssue!(project,issue,{projectKey:project.key});
  assert.ok(written.availability==='available');
  assert.equal(written.title,'Пересчитать остатки к пятнице');
  assert.equal(written.description.pairText,'Сверить **накладные**\n\n- [ ] пломбы');
  await source.writeBack!(project,issue,{title:'Только название'});
  assert.deepEqual(state.writes.at(-1)?.body,{title:'Только название'},'fields that did not change are not sent');
});

test(docs+'repos/repos#get-a-repository and the token scopes decide whether writes are allowed',async t=>{
  const {source,state}=await setup(t);
  await source.checkWriteAccess!(project);
  state.scopes='repo, read:org';
  await source.checkWriteAccess!(project);
  state.scopes='public_repo';
  await rejects(source.checkWriteAccess!(project),'write-denied','public_repo cannot write to a private repository');
  state.scopes='read:org';
  await rejects(source.checkWriteAccess!(project),'write-denied');
  state.scopes=undefined;
  state.permissions={push:false};
  await rejects(source.checkWriteAccess!(project),'write-denied','a read-only collaborator cannot edit issues');
  state.permissions=undefined;
  state.reply={status:403,body:{message:'Resource not accessible by personal access token',
    documentation_url:'https://docs.github.com/rest/issues/issues#update-an-issue',status:'403'}};
  await rejects(source.writeBack!(project,issue,{title:'Без права записи'}),'write-denied');
  state.reply={status:401,body:{message:'Bad credentials'}};
  await rejects(source.writeBack!(project,issue,{title:'Отозванный токен'}),'authorization');
});

test(docs+'repos/repos#get-a-repository: an empty scope list does not prove a missing write right',async t=>{
  const {source,state}=await setup(t);
  state.scopes='';
  await source.checkWriteAccess!(project);
  await source.writeBack!(project,issue,{title:'Права подтверждает запись'});
  assert.equal(state.writes.length,1);
  state.reply={status:403,body:{message:'Resource not accessible by personal access token',status:'403'}};
  await rejects(source.writeBack!(project,issue,{title:'Без права записи'}),'write-denied','the first refused write still stops writeback');
});

test(docs+'using-the-rest-api/rate-limits-for-the-rest-api applies to writes',async t=>{
  const {source,state}=await setup(t);
  state.reply={status:429,headers:{'retry-after':'17'}};
  await rejects(source.writeBack!(project,issue,{title:'Позже'}),'retry',17_000);
  state.reply={status:403,headers:{'retry-after':'23'},body:{message:'You have exceeded a secondary rate limit.'}};
  await rejects(source.writeBack!(project,issue,{title:'Позже'}),'retry',23_000);
  assert.deepEqual(state.writes,[]);
});
