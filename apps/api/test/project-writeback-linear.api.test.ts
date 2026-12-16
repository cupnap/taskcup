import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {connectLinearProjectSource} from '../src/modules/peer-sync/providers/linear-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {linearFixture,team,token} from './fixtures/project-source-linear';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';
import {described} from './fixtures/source-description';

const docs='https://linear.app/developers/';
async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const remote=await linearFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:'https://linear.app/acme',provider:'linear',version:1,available:true,oauthPeerId:null};
  const source=await connectLinearProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal);
  return {source,state:remote.state};
}
const rejects=(promise:Promise<unknown>,reason:SourceFailure['reason'],detail?:number|string)=>
  assert.rejects(promise,error=>error instanceof SourceFailure && error.reason===reason && (typeof detail!=='number' || error.retryAfterMs===detail),
    typeof detail==='string'?detail:undefined);
const issue={id:'issue-3',key:'DOCK-3'};
const context={projectKey:team.key};

test(docs+'graphql issueUpdate receives the title, the Markdown description and the due date',async t=>{
  const {source,state}=await setup(t);
  assert.equal(source.capabilities.writeBack,'source');
  assert.deepEqual(source.capabilities.writableFields,['title','description','dueDate']);
  assert.equal(source.checkWriteAccess,undefined,'Linear does not report the permissions of a key');
  await source.writeBack!(team,issue,{title:'Согласовать расписание доков',
    description:described('Сверить **окна** разгрузки\n\n- [ ] север'),dueDate:'2025-02-14'});
  assert.deepEqual(state.writes,[{id:'issue-3',input:{title:'Согласовать расписание доков',
    description:'Сверить **окна** разгрузки\n\n- [ ] север',dueDate:'2025-02-14'}}]);
  const written=await source.readIssue!(team,issue,context);
  assert.ok(written.availability==='available');
  assert.equal(written.title,'Согласовать расписание доков');
  assert.equal(written.description.pairText,'Сверить **окна** разгрузки\n\n- [ ] север');
  assert.equal(written.dueDate,'2025-02-14');
  await source.writeBack!(team,issue,{dueDate:null});
  assert.deepEqual(state.writes.at(-1)?.input,{dueDate:null},'fields that did not change are not sent');
});

test(docs+'graphql errors of a write are told apart',async t=>{
  const {source,state}=await setup(t);
  state.mode='forbidden';
  await rejects(source.writeBack!(team,issue,{title:'Ключ только для чтения'}),'write-denied');
  state.mode='unauthorized';
  await rejects(source.writeBack!(team,issue,{title:'Отозванный ключ'}),'authorization');
  state.mode='ok';
  await rejects(source.writeBack!(team,{id:'issue-missing',key:'DOCK-99'},{title:'Удалённая задача'}),'unavailable');
  assert.deepEqual(state.writes,[]);
});

test(docs+'rate-limiting applies to writes',async t=>{
  const {source,state}=await setup(t);
  state.mode='ratelimited';
  await rejects(source.writeBack!(team,issue,{title:'Позже'}),'retry',17_000);
  assert.deepEqual(state.writes,[]);
});
