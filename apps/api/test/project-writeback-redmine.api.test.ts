import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {connectRedmineProjectSource} from '../src/modules/peer-sync/providers/redmine-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {redmineDocs,redmineFixture,sourceProject} from './fixtures/project-source-redmine';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';
import {described} from './fixtures/source-description';

const context={projectKey:sourceProject.key};
const textile={id:'101',key:'WO-101'},markdown={id:'102',key:'WO-102'};

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const {base,state}=await redmineFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:base,provider:'redmine',version:1,available:true,oauthPeerId:null};
  const source=await connectRedmineProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token:'fixture-key'},new AbortController().signal);
  return {source,state};
}
const rejects=(promise:Promise<unknown>,reason:SourceFailure['reason'],detail?:number|string)=>
  assert.rejects(promise,error=>error instanceof SourceFailure && error.reason===reason && (typeof detail!=='number' || error.retryAfterMs===detail),
    typeof detail==='string'?detail:undefined);
const description=(text:string)=>described(text);

test(redmineDocs+'Issues#Updating-an-issue keeps Textile for a Textile description and Markdown otherwise',async t=>{
  const {source,state}=await setup(t);
  assert.equal(source.capabilities.writeBack,'source');
  assert.deepEqual(source.capabilities.writableFields,['title','description','dueDate']);
  await source.writeBack!(sourceProject,textile,{title:'Пересчитать запас к пятнице',description:description('## Итог\n\n**Готово** к отгрузке'),
    dueDate:'2025-02-07'});
  assert.deepEqual(state.writes,[{path:'/issues/101.json',contentType:'application/json',
    body:{issue:{subject:'Пересчитать запас к пятнице',description:'h2. Итог\n\n*Готово* к отгрузке',due_date:'2025-02-07'}}}]);
  const written=await source.readIssue!(sourceProject,textile,context);
  assert.ok(written.availability==='available');
  assert.deepEqual([written.title,written.dueDate,written.description.pairText],
    ['Пересчитать запас к пятнице','2025-02-07','h2. Итог\n\n*Готово* к отгрузке'],'the stored CRLF reads back as the text that was written');

  await source.writeBack!(sourceProject,markdown,{description:description('**Ячейка** B-3'),dueDate:null});
  assert.deepEqual(state.writes.at(-1)?.body,{issue:{description:'**Ячейка** B-3',due_date:null}},'a Markdown description stays Markdown');
  const moved=await source.readIssue!(sourceProject,markdown,context);
  assert.ok(moved.availability==='available');
  assert.deepEqual([moved.description.pairText,moved.dueDate],['**Ячейка** B-3',null]);
});

test(redmineDocs+'Users and '+redmineDocs+'Roles decide whether the key may edit issues',async t=>{
  const {source,state}=await setup(t);
  await source.checkWriteAccess!(sourceProject);
  state.permissions=['view_issues','add_issue_notes'];
  await rejects(source.checkWriteAccess!(sourceProject),'write-denied','a role without edit_issues cannot write');
  state.permissions=['view_issues','edit_own_issues'];
  await source.checkWriteAccess!(sourceProject);
  state.permissions=['view_issues'];
  state.admin=true;
  await source.checkWriteAccess!(sourceProject);

  state.ignoreWrites=true;
  await rejects(source.writeBack!(sourceProject,textile,{title:'Поле только для чтения'}),'write-denied',
    'an attribute the workflow keeps read-only is dropped with 204');
  state.ignoreWrites=false;
  state.writeStatus=403;
  await rejects(source.writeBack!(sourceProject,textile,{title:'Без права записи'}),'write-denied');
  state.writeStatus=422;
  await rejects(source.writeBack!(sourceProject,textile,{title:' '}),'invalid-response');
});

test(redmineDocs+'api#Authentication: a busy server asks writes to wait',async t=>{
  const {source,state}=await setup(t);
  state.writeStatus=429;
  await rejects(source.writeBack!(sourceProject,textile,{title:'Позже'}),'retry',17_000);
  state.writeStatus=503;
  await rejects(source.writeBack!(sourceProject,textile,{title:'Позже'}),'retry',17_000);
});
