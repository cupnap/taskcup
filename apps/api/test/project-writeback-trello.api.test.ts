import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {markdownToDocument,type RichDocument} from '@taskcup/shared';
import {remoteFingerprints} from '../src/modules/peer-sync/project-batch';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {framedPairText} from '../src/modules/peer-sync/providers/writeback-text';
import {connectTrelloProjectSource} from '../src/modules/peer-sync/providers/trello-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {apiKey,board,boardKey,token,trelloFixture,workspaceId} from './fixtures/project-source-trello';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';
import {described,documented} from './fixtures/source-description';

const docs='https://developer.atlassian.com/cloud/trello/rest/';
const project={id:board.id,key:boardKey,name:board.name};
const context={projectKey:boardKey};
async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const fixture=await trelloFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:fixture.origin,provider:'trello',version:1,available:true,oauthPeerId:null};
  const source=await connectTrelloProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token,apiKey},new AbortController().signal);
  const issue=(index:number)=>({id:fixture.state.cards[index]!.id,key:boardKey+'-'+(index+1)});
  return {...fixture,source,issue};
}
const rejects=(promise:Promise<unknown>,reason:SourceFailure['reason'],detail?:number|string)=>
  assert.rejects(promise,error=>error instanceof SourceFailure && error.reason===reason && (typeof detail!=='number' || error.retryAfterMs===detail),
    typeof detail==='string'?detail:undefined);

test(docs+'api-group-cards/#api-cards-id-put writes the name, the description without checklists and links, and the due date',async t=>{
  const {source,state,issue}=await setup(t);
  assert.equal(source.capabilities.writeBack,'source');
  assert.deepEqual(source.capabilities.writableFields,['title','description','dueDate']);
  const before=await source.readIssue!(project,issue(0),context);
  assert.ok(before.availability==='available' && before.description.document);
  const frame=before.description.document.content.slice(-3);
  assert.equal(before.description.pairText,framedPairText('**Сверить** накладные\n\n- первая строка',[],frame));
  assert.deepEqual(frame.map(block=>block.type),['heading','taskList','bulletList']);
  const edited:RichDocument={type:'doc',version:1,content:[...markdownToDocument('Обновить **накладные**').content,...frame]};
  await source.writeBack!(project,issue(0),{title:'Пересчитать запас к пятнице',description:documented(edited),dueDate:'2025-02-14'});
  assert.deepEqual(state.writes,[{method:'PUT',path:'/1/cards/'+issue(0).id,
    body:{name:'Пересчитать запас к пятнице',desc:'Обновить **накладные**',due:'2025-02-14T09:00:00.000Z'}}]);
  const written=await source.readIssue!(project,issue(0),context);
  assert.ok(written.availability==='available' && written.description.document);
  assert.equal(written.title,'Пересчитать запас к пятнице');
  assert.equal(written.description.pairText,framedPairText('Обновить **накладные**',[],frame));
  assert.deepEqual(written.description.document.content.slice(-3),frame,'checklists and links are not copied into the description');
  assert.equal(written.description.document.content.filter(block=>block.type==='taskList').length,1);
  assert.equal(written.dueDate,'2025-02-14');

  await rejects(source.writeBack!(project,issue(0),{description:documented({type:'doc',version:1,content:edited.content.slice(0,-1)})}),
    'invalid-response','an edited checklist or link block is a Trello record of its own');
  await source.writeBack!(project,issue(1),{description:described('Новый *текст*'),dueDate:'2025-03-01'});
  assert.deepEqual(state.writes.at(-1)?.body,{desc:'Новый _текст_',due:'2025-03-01T12:00:00.000Z'},'a new due date takes noon UTC');
  await source.writeBack!(project,issue(0),{dueDate:null});
  assert.deepEqual(state.writes.at(-1)?.body,{due:null});
  const cleared=await source.readIssue!(project,issue(0),context);
  assert.ok(cleared.availability==='available');
  assert.equal(cleared.dueDate,null);
});

test(docs+'api-group-cards/ checklists, link attachments and an overflowing name take part in the compared description',async t=>{
  const {source,state,issue}=await setup(t);
  const compared=async()=>{
    const card=await source.readIssue!(project,issue(0),context);
    assert.ok(card.availability==='available');
    return remoteFingerprints(card).description;
  };
  const before=await compared();
  type Item={state:'complete'|'incomplete'};
  const item=(state.cards[0]!.checklists[0] as {checkItems:Item[]}).checkItems[0]!;
  item.state=item.state==='complete'?'incomplete':'complete';
  const ticked=await compared();
  assert.notEqual(ticked,before,'a checklist item ticked in Trello is a source edit of the description');
  state.cards[0]!.name='Сверить '+'накладные '.repeat(30);
  const overflowing=await compared();
  assert.notEqual(overflowing,ticked,'the full name of an overlong card is shown before the description');
  state.cards[0]!.name='Сверить накладные';
  assert.notEqual(await compared(),overflowing,'a name that no longer overflows leaves the description');
});

test(docs+'api-group-tokens/#api-tokens-token-get and board memberships decide whether writes are allowed',async t=>{
  const {source,state,issue}=await setup(t);
  await source.checkWriteAccess!(project);
  assert.ok(state.requests.some(url=>url.pathname==='/1/tokens/'+token && url.searchParams.get('fields')==='idMember,permissions'));
  state.permissions=[{idModel:board.id,modelType:'board',read:true,write:true}];
  await source.checkWriteAccess!(project);
  state.permissions=[{idModel:workspaceId,modelType:'organization',read:true,write:true}];
  await source.checkWriteAccess!(project);
  state.permissions=[{idModel:'*',modelType:'board',read:true,write:false},{idModel:'*',modelType:'organization',read:true,write:false}];
  await rejects(source.checkWriteAccess!(project),'write-denied','a read-only token cannot edit cards');
  state.permissions=[{idModel:'*',modelType:'board',read:true,write:true}];
  state.memberType='observer';
  await rejects(source.checkWriteAccess!(project),'write-denied','a board observer cannot edit cards');
  state.memberType='normal';
  state.writeDenied=true;
  await rejects(source.writeBack!(project,issue(0),{title:'Без права записи'}),'write-denied');
  state.revoked=true;
  await rejects(source.writeBack!(project,issue(0),{title:'Отозванный токен'}),'authorization');
  assert.deepEqual(state.writes,[]);
});

test('https://developer.atlassian.com/cloud/trello/guides/rest-api/rate-limits/ applies to writes',async t=>{
  const {source,state,issue}=await setup(t);
  state.limitedPath=/^\/1\/cards\//u;
  state.limited=1;
  await rejects(source.writeBack!(project,issue(0),{title:'Позже'}),'retry',10_000);
  state.limited=1;
  state.retryAfter='7';
  await rejects(source.writeBack!(project,issue(0),{title:'Позже'}),'retry',7_000);
  assert.deepEqual(state.writes,[]);
});
