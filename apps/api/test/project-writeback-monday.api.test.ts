import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {connectMondayProjectSource} from '../src/modules/peer-sync/providers/monday-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {board,boardKey,ids,keys,mondayFixture} from './fixtures/project-source-monday';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';
import {described} from './fixtures/source-description';

const docs='https://developer.monday.com/api-reference/';
const project={id:board.id,key:boardKey,name:board.name};
const context={projectKey:boardKey};
const press={id:ids.press,key:keys.press},draft={id:ids.draft,key:keys.draft};

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const fixture=await mondayFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:fixture.base,provider:'monday',version:1,available:true,oauthPeerId:null};
  const source=await connectMondayProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token:'monday-fixture'},new AbortController().signal);
  return {source,state:fixture.state};
}
const refusal=(detail:string)=>(error:unknown)=>error instanceof SourceFailure && error.reason==='invalid-response' && error.detail===detail;
const rejects=(promise:Promise<unknown>,reason:SourceFailure['reason'],detail?:number|string)=>
  assert.rejects(promise,error=>error instanceof SourceFailure && error.reason===reason && (typeof detail!=='number' || error.retryAfterMs===detail),
    typeof detail==='string'?detail:undefined);

test(docs+'reference/columns#change-multiple-column-values writes the name, the long text and the date',async t=>{
  const {source,state}=await setup(t);
  assert.equal(source.capabilities.writeBack,'source');
  const markdown='Собрать **логотипы**\n\n- цитаты';
  await source.writeBack!(project,press,{title:'Prepare the press kit',description:described(markdown),dueDate:'2025-02-21'});
  assert.deepEqual(state.writes,[{board:board.id,item:ids.press,
    values:JSON.stringify({name:'Prepare the press kit',long_text:{text:'Собрать логотипы\n• цитаты'},date4:{date:'2025-02-21'}})}]);
  const written=await source.readIssue!(project,press,context);
  assert.ok(written.availability==='available');
  assert.deepEqual([written.title,written.description.text,written.dueDate],['Prepare the press kit','Собрать логотипы\n• цитаты','2025-02-21']);

  await source.writeBack!(project,press,{description:described(''),dueDate:null});
  assert.equal(state.writes.at(-1)?.values,JSON.stringify({long_text:null,date4:null}),'empty values clear the columns');
  const cleared=await source.readIssue!(project,press,context);
  assert.ok(cleared.availability==='available');
  assert.deepEqual([cleared.description.text,cleared.dueDate],['',null]);

  await rejects(source.writeBack!(project,draft,{description:described('Черновик')}),'invalid-response',
    'the subitem board has no long text column');
  assert.equal(state.writes.length,2,'nothing is sent when a field has no column');
  await assert.rejects(source.writeBack!(project,press,{title:'Не уйдёт',description:described('x'.repeat(2001))}),
    refusal('description:too-long:2001:2000'),'reference/long-text accepts up to 2,000 characters');
  await assert.rejects(source.writeBack!(project,press,{description:described('📦'.repeat(1001))}),
    refusal('description:too-long:2002:2000'),'characters outside the basic plane count as the two units they take');
  assert.equal(state.writes.length,2);
  await source.writeBack!(project,press,{description:described('ж'.repeat(2000))});
  assert.equal(state.pressText?.length,2000,'a description of exactly the limit is written');
});

test(docs+'reference/me and '+docs+'reference/boards decide whether the account may edit the board',async t=>{
  const {source,state}=await setup(t);
  await source.checkWriteAccess!(project);
  state.permissions='owners';
  await rejects(source.checkWriteAccess!(project),'write-denied','only owners edit this board');
  state.permissions='everyone';
  state.viewOnly=true;
  await rejects(source.checkWriteAccess!(project),'write-denied','a viewer never edits');

  state.writeReply={status:403,body:{errors:[{message:'User unauthorized to perform action',path:['change_multiple_column_values'],
    extensions:{code:'UserUnauthorizedException',status_code:403}}],account_id:9123}};
  await rejects(source.writeBack!(project,press,{title:'Без права записи'}),'write-denied');
  state.writeReply={status:200,body:{data:null,errors:[{message:'Required permissions are missing',
    extensions:{code:'missingRequiredPermissions',status_code:200,required_scopes:['boards:write']}}],account_id:9123}};
  await rejects(source.writeBack!(project,press,{title:'Без права записи'}),'write-denied','an app without boards:write cannot edit');
  state.writeReply={status:401,body:{errors:[{message:'Not Authenticated',extensions:{code:'Unauthorized',status_code:401}}]}};
  await rejects(source.writeBack!(project,press,{title:'Отозванный токен'}),'authorization');
});

test(docs+'docs/errors: rate and complexity limits make writes wait',async t=>{
  const {source,state}=await setup(t);
  state.writeReply={status:429,body:{errors:[{message:'Rate Limit Exceeded',extensions:{code:'RATE_LIMIT_EXCEEDED',status_code:429}}],
    account_id:9123},headers:{'retry-after':'31'}};
  await rejects(source.writeBack!(project,press,{title:'Позже'}),'retry',31_000);
  state.writeReply={status:200,body:{data:null,errors:[{message:'Complexity budget exhausted',
    extensions:{code:'COMPLEXITY_BUDGET_EXHAUSTED',status_code:429,retry_in_seconds:23}}],account_id:9123}};
  await rejects(source.writeBack!(project,press,{title:'Позже'}),'retry',23_000);
});
