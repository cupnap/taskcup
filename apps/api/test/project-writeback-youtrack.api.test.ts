import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {connectYouTrackProjectSource} from '../src/modules/peer-sync/providers/youtrack-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {day,project,states,types,youtrackFixture,youtrackIssue,type YouTrackSource} from './fixtures/project-source-youtrack';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';
import {described} from './fixtures/source-description';

const docs='https://www.jetbrains.com/help/youtrack/devportal/';
const sourceProject={id:project.id,key:'WH',name:project.name};
const issue={id:'2-42',key:'WH-2'};
const context={projectKey:sourceProject.key};

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const task=youtrackIssue(2,{summary:'Пересчитать запас',description:'Сверить остатки',fields:{state:states.progress,type:types.task,due:day(20)}});
  const remote:YouTrackSource={issues:[task],comments:new Map(),workItems:new Map(),attachments:new Map(),files:new Map(),
    sprintIssues:[],status:200,calls:[],writes:[]};
  const base=await youtrackFixture(t,remote);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:base,provider:'youtrack',version:1,available:true,oauthPeerId:null};
  const source=await connectYouTrackProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token:'perm:warehouse.reader'},
    new AbortController().signal);
  return {source,remote,task};
}
const rejects=(promise:Promise<unknown>,reason:SourceFailure['reason'],detail?:number|string)=>
  assert.rejects(promise,error=>error instanceof SourceFailure && error.reason===reason && (typeof detail!=='number' || error.retryAfterMs===detail),
    typeof detail==='string'?detail:undefined);

test(docs+'operations-api-issues.html receives the summary, the Markdown description and the Due Date field',async t=>{
  const {source,remote}=await setup(t);
  assert.equal(source.capabilities.writeBack,'source');
  assert.deepEqual(source.capabilities.writableFields,['title','description','dueDate']);
  assert.equal(source.checkWriteAccess,undefined,'YouTrack reports account permissions only through Hub');
  await source.writeBack!(sourceProject,issue,{title:'Пересчитать запас к пятнице',
    description:described('Сверить **остатки**\n\n- [ ] пломбы'),dueDate:'2025-02-14'});
  assert.deepEqual(remote.writes,[{path:'/api/issues/2-42',body:{summary:'Пересчитать запас к пятнице',description:'Сверить **остатки**\n\n- [ ] пломбы',
    customFields:[{id:'92-7',name:'Due Date',$type:'DateIssueCustomField',value:Date.UTC(2025,1,14,12)}]}}]);
  assert.equal(remote.calls.at(-1)?.query.get('fields'),'id,summary,description');
  const written=await source.readIssue!(sourceProject,issue,context);
  assert.ok(written.availability==='available');
  assert.equal(written.title,'Пересчитать запас к пятнице');
  assert.equal(written.description.pairText,'Сверить **остатки**\n\n- [ ] пломбы');
  assert.equal(written.dueDate,'2025-02-14');
  await source.writeBack!(sourceProject,issue,{dueDate:null});
  assert.deepEqual(remote.writes!.at(-1)?.body,{customFields:[{id:'92-7',name:'Due Date',$type:'DateIssueCustomField',value:null}]},
    'fields that did not change are not sent');
  await source.writeBack!(sourceProject,issue,{title:'Только название'});
  assert.deepEqual(remote.writes!.at(-1)?.body,{summary:'Только название'});
});

test(docs+'operations-api-issues.html: a project without a Due Date field cannot receive one',async t=>{
  const {source,remote,task}=await setup(t);
  task.customFields=task.customFields.filter(field=>field.name!=='Due Date');
  await rejects(source.writeBack!(sourceProject,issue,{title:'Срок',dueDate:'2025-02-14'}),'invalid-response');
  assert.deepEqual(remote.writes,[]);
});

test(docs+'api-entity-ProjectCustomField.html: a private Due Date is never overwritten',async t=>{
  const {source,remote}=await setup(t);
  remote.privateFields=new Set(['Due Date']);
  for (const dueDate of [null,'2025-02-14'])
    await assert.rejects(source.writeBack!(sourceProject,issue,{dueDate}),error=>error instanceof SourceFailure &&
      error.reason==='invalid-response' && error.detail==='dueDate:private-field');
  assert.equal(remote.writes?.length,0);
  await source.writeBack!(sourceProject,issue,{title:'Сверить остатки до пятницы'});
  assert.deepEqual(remote.writes!.at(-1)?.body,{summary:'Сверить остатки до пятницы'});
});

test(docs+'operations-api-issues.html refusals of a write are told apart',async t=>{
  const {source,remote}=await setup(t);
  remote.status=403;
  await rejects(source.writeBack!(sourceProject,issue,{title:'Без права Update Issue'}),'write-denied');
  remote.status=401;
  await rejects(source.writeBack!(sourceProject,issue,{title:'Отозванный токен'}),'authorization');
  remote.status=200;
  await rejects(source.writeBack!(sourceProject,{id:'2-99',key:'WH-99'},{title:'Удалённая задача'}),'unavailable');
  assert.deepEqual(remote.writes,[]);
});

test(docs+'operations-api-issues.html rate limits and outages apply to writes',async t=>{
  const {source,remote}=await setup(t);
  remote.status=429;
  remote.retryAfter='17';
  await rejects(source.writeBack!(sourceProject,issue,{title:'Позже'}),'retry',17_000);
  remote.status=503;
  remote.retryAfter=undefined;
  await rejects(source.writeBack!(sourceProject,issue,{title:'Позже'}),'retry');
  assert.deepEqual(remote.writes,[]);
});
