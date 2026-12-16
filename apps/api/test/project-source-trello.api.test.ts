import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {text as readText} from 'node:stream/consumers';
import type {RichDocument} from '@taskcup/shared';
import {readQueuedIssue} from '../src/modules/peer-sync/project-issue-reading';
import {confirmedMissing} from '../src/modules/peer-sync/project-audience';
import {SourceFailure,type SourceIssue} from '../src/modules/peer-sync/project-source';
import {connectTrelloProjectSource} from '../src/modules/peer-sync/providers/trello-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {issueFixture} from './issues-fixture';
import {withWebhookEnv} from './fixtures/webhooks';
import {apiKey,board,boardKey,card,comment,copiedComment,fileBytes,lists,member,token,trelloFixture,upload} from './fixtures/project-source-trello';

const docs='https://developer.atlassian.com/cloud/trello/';
const project={id:board.id,key:boardKey,name:board.name};
const context={projectKey:boardKey};
const start={page:null,watermark:null};
type Available=Extract<SourceIssue,{availability:'available'}>;

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const fixture=await trelloFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:fixture.origin,provider:'trello',version:1,available:true,oauthPeerId:null};
  const source=await connectTrelloProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token,apiKey},new AbortController().signal);
  return {...fixture,source};
}

async function rejection(action:Promise<unknown>) {
  try {await action;}
  catch (error) {
    assert.ok(error instanceof SourceFailure,String(error));
    return error;
  }
  assert.fail('the request should fail');
}

function nodes(doc:RichDocument|undefined) {
  const found:{type:string;attrs?:Record<string,unknown>}[]=[];
  const walk=(node:unknown)=>{
    if (!node || typeof node!=='object') return;
    const value=node as {type:string;attrs?:Record<string,unknown>;content?:unknown[];marks?:unknown[]};
    found.push(value);
    for (const child of value.content??[]) walk(child);
    for (const mark of value.marks??[]) walk(mark);
  };
  walk(doc);
  return found;
}

test(docs+'rest/api-group-boards/ reads boards, lists and cards as a rescanned project source',async t=>{
  const {source,state}=await setup(t);
  assert.deepEqual(source.capabilities,{changes:'rescan',webhooks:false,writeBack:'source',writableFields:['title','description','dueDate'],
    issueParticipants:true,environment:['statuses','types']});
  assert.deepEqual((await source.projects(null)).items,[project]);
  const environment=await source.environment!(project);
  assert.deepEqual(environment.statuses?.map(s=>[s.name,s.category]),[['To Do','todo'],['Doing','in-progress'],['Done','done'],['Archived','done']]);
  assert.deepEqual(environment.types?.map(type=>type.level),['standard']);
  const page=await source.issues(project,start,{...context,environment});
  assert.equal(page.next,null);
  assert.deepEqual(page.items.map(i=>i.key),['WLP-4','WLP-3','WLP-2','WLP-1']);
  const first=page.items.find(i=>i.key==='WLP-1') as Available;
  assert.equal(first.availability,'available');
  assert.equal(first.title,'Пересчитать запас');
  assert.deepEqual(first.status,{id:lists[0]!.id,name:'To Do'});
  assert.deepEqual(first.labels,['stock','red']);
  assert.equal(first.dueDate,'2025-02-01');
  assert.deepEqual(first.assignee,{id:member.id,name:member.fullName,active:true});
  assert.deepEqual([first.comments,first.attachments,first.worklogs,first.parent,first.priority],[1,1,0,null,null]);
  assert.equal(first.created,new Date(Number.parseInt(first.id.slice(0,8),16)*1000).toISOString());
  const doc=nodes(first.description.document);
  assert.deepEqual(doc.filter(n=>n.type==='taskItem').map(n=>n.attrs),[{localId:card(1).id.slice(0,20)+'7101',state:'DONE'},
    {localId:card(1).id.slice(0,20)+'7102',state:'TODO'}]);
  assert.ok(doc.some(n=>n.type==='strong'),'Markdown emphasis survives');
  assert.ok(doc.some(n=>n.type==='link' && n.attrs?.href==='https://carrier.example/orders/17'),'link attachments stay as links');
  assert.deepEqual(first.description.warnings,[]);
  const archived=page.items.find(i=>i.key==='WLP-4') as Available;
  assert.deepEqual(archived.status,{id:'archived',name:'Archived'});
  const comments=await source.details(project,first,'comment',null,context);
  assert.equal(comments.next,null);
  const note=comments.items[0]!;
  assert.equal(note.kind==='comment' && note.body.text,'Паллеты посчитаны');
  assert.deepEqual(note.author,{id:member.id,name:member.fullName,active:false});
  const files=await source.details(project,first,'attachment',null,context);
  assert.deepEqual(files.items.map(f=>f.kind==='attachment' && [f.id,f.name,f.size,f.mediaType]),[[upload.id,'waybill.txt',5,'text/plain']]);
  assert.deepEqual((await source.details(project,first,'worklog',null,context)).items,[]);
  assert.equal(await readText(await source.attachment(project,first,upload.id,5)),fileBytes);
  assert.deepEqual((await source.people(project,null)).items,[{id:member.id,name:member.fullName,active:true}]);
  assert.ok(state.requests.every(url=>!url.searchParams.has('key') && !url.searchParams.has('token')),'credentials travel only in the header');
});

test(docs+'guides/rest-api/nested-resources/ pages board cards newest first by ObjectId',async t=>{
  const {source,state}=await setup(t);
  state.cards=Array.from({length:150},(_,index)=>card(index+1));
  const first=await source.issues(project,start,context);
  assert.equal(first.items.length,100);
  assert.equal(first.next,card(51).id);
  const second=await source.issues(project,{page:first.next,watermark:first.watermark},context);
  assert.equal(second.items.length,50);
  assert.equal(second.next,null);
  assert.equal(new Set([...first.items,...second.items].map(i=>i.key)).size,150);
  assert.equal(state.requests.filter(url=>url.pathname.endsWith('/cards'))[1]?.searchParams.get('before'),card(51).id);
  assert.equal((await rejection(source.issues(project,{page:'not-a-card',watermark:null},context))).reason,'invalid-cursor');
});

test(docs+'guides/rest-api/rate-limits/ waits for the reported window or Retry-After',async t=>{
  const {source,state}=await setup(t);
  state.limited=1;
  const windowed=await rejection(source.issues(project,start,context));
  assert.deepEqual([windowed.reason,windowed.retryAfterMs],['retry',10_000]);
  state.limited=1;
  state.retryAfter='17';
  const explicit=await rejection(source.issues(project,start,context));
  assert.deepEqual([explicit.reason,explicit.retryAfterMs],['retry',17_000]);
});

test(docs+'guides/rest-api/authorization/ separates a revoked token from a card outside the board',async t=>{
  const {source,state,touch}=await setup(t);
  const [first,second]=state.cards;
  state.hidden.add(first!.id);
  assert.deepEqual(await readQueuedIssue(source,project,{id:first!.id,key:'WLP-1'},context),{id:first!.id,key:'WLP-1',availability:'unavailable'});
  touch(second!.id,{idBoard:'5f1a2b3c4d5e6f7a8b9cffff'},'2025-01-19T00:00:00.000Z');
  assert.equal((await source.readIssue!(project,{id:second!.id,key:'WLP-2'},context)).availability,'unavailable');
  assert.equal((await rejection(source.details(project,{id:second!.id,key:'WLP-2'},'attachment',null,context))).reason,'unavailable');
  state.revoked=true;
  assert.equal((await rejection(source.projects(null))).reason,'authorization');
  assert.equal((await rejection(readQueuedIssue(source,project,{id:card(3).id,key:'WLP-3'},context))).reason,'authorization');
});

test(docs+'rest/api-group-actions/ confirms deleted comments by identity',async t=>{
  const {source,state}=await setup(t);
  const first=state.cards[0]!;
  const kept=state.comments.get(first.id)![0]!.id,deleted='5f1a2b3c4d5e6f7a8b9c3999';
  assert.deepEqual([...await confirmedMissing(source,project,{id:first.id,key:'WLP-1'},'comment',[kept,deleted],context)],[deleted]);
  state.comments.get(first.id)!.push({...state.comments.get(first.id)![0]!,id:'5f1a2b3c4d5e6f7a8b9c3002'});
  assert.equal((await rejection(source.details(project,{id:first.id,key:'WLP-1'},'comment',null,context))).reason,'retry',
    'a comment page that disagrees with the card badge is read again');
});

test(docs+'guides/rest-api/action-types/ reads the comments a copied card brought along as copyCommentCard',async t=>{
  const {source,state}=await setup(t);
  const copy=state.cards[1]!;
  copy.badges={...copy.badges,comments:3};
  state.comments.set(copy.id,[copiedComment(copy,'3101','Проверено при приёмке','2025-01-10T09:00:00.000Z'),
    copiedComment(copy,'3102','Склад *закрыт*','2025-01-11T09:00:00.000Z'),comment(copy,'3103','Копия сверена','2025-01-19T09:00:00.000Z')]);
  const page=await source.details(project,{id:copy.id,key:'WLP-2'},'comment',null,context);
  assert.deepEqual(page.items.map(item=>item.id).sort(),[id3('3101'),id3('3102'),id3('3103')]);
  assert.equal(page.next,null);
  assert.deepEqual(page.problems??[],[]);
});

test(docs+'guides/rest-api/rate-limits/ confirms hundreds of kept comments within 100 requests per token window',async t=>{
  const {source,state}=await setup(t);
  const first=state.cards[0]!;
  const kept=Array.from({length:180},(_,index)=>comment(first,String(4000+index),'Строка '+index,'2025-01-18T10:00:00.000Z'));
  state.comments.set(first.id,kept);
  const deleted='5f1a2b3c4d5e6f7a8b9c3999';
  state.budget=100;
  let hidden:Set<string>|undefined,retries=0;
  for (let call=0;call<10 && !hidden;call++) {
    try {hidden=await source.hiddenDetailIds!(project,{id:first.id,key:'WLP-1'},'comment',[...kept.map(row=>row.id),deleted]);}
    catch (error) {
      assert.ok(error instanceof SourceFailure && error.reason==='retry' && error.retryAfterMs!==undefined,String(error));
      retries++;
      state.budget=100;
    }
  }
  assert.ok(hidden,'the check must finish; rate-limited retries: '+retries);
  assert.deepEqual([...hidden],[deleted]);
});

function id3(suffix:string) {
  return '5f1a2b3c4d5e6f7a8b9c'+suffix;
}
