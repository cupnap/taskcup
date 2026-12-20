import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {markdownToDocument,type RichDocument} from '@taskcup/shared';
import {remoteFingerprints} from '../src/modules/peer-sync/project-batch';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {framedPairText} from '../src/modules/peer-sync/providers/writeback-text';
import {connectClickUpProjectSource} from '../src/modules/peer-sync/providers/clickup-project';
import {clickUpIssueKey} from '../src/modules/peer-sync/providers/clickup-spaces';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {checklist,clickUpFixture,ids,remoteProject,token} from './fixtures/project-source-clickup';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';
import {described,documented} from './fixtures/source-description';

const docs='https://developer.clickup.com/reference/';
const project={id:remoteProject,key:'PR',name:'Product'};
const context={projectKey:project.key};
async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const remote=await clickUpFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:remote.origin,provider:'clickup',version:1,available:true,oauthPeerId:null};
  const source=await connectClickUpProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal);
  return {source,...remote};
}
const rejects=(promise:Promise<unknown>,reason:SourceFailure['reason'],detail?:number|string)=>
  assert.rejects(promise,error=>error instanceof SourceFailure && error.reason===reason && (typeof detail!=='number' || error.retryAfterMs===detail),
    typeof detail==='string'?detail:undefined);
const story={id:ids.story,key:clickUpIssueKey(ids.story)},other={id:ids.other,key:clickUpIssueKey(ids.other)};

test(docs+'updatetask writes the name, Markdown without checklists and the due date',async t=>{
  const {source,state}=await setup(t);
  assert.equal(source.capabilities.writeBack,'source');
  assert.deepEqual(source.capabilities.writableFields,['title','description','dueDate']);
  const before=await source.readIssue!(project,story,context);
  assert.ok(before.availability==='available' && before.description.document);
  const frame=before.description.document.content.slice(-2);
  assert.equal(before.description.pairText,framedPairText('**Count** the stock',[],frame));
  assert.deepEqual(frame.map(block=>block.type),['paragraph','taskList']);
  const edited:RichDocument={type:'doc',version:1,content:[...markdownToDocument('Count the **pallets**').content,...frame]};
  await source.writeBack!(project,story,{title:'Count pallets',description:documented(edited),dueDate:'2026-01-09'});
  assert.deepEqual(state.writes,[{method:'PUT',path:'/task/'+ids.story,
    body:{name:'Count pallets',markdown_content:'Count the **pallets**',due_date:Date.parse('2026-01-09T00:00:00.000Z')}}],
    'the due date keeps its time of day');
  const written=await source.readIssue!(project,story,context);
  assert.ok(written.availability==='available' && written.description.document);
  assert.equal(written.title,'Count pallets');
  assert.equal(written.description.pairText,framedPairText('Count the **pallets**',[],frame));
  assert.deepEqual(written.description.document.content.slice(-2),frame,'checklists are not copied into the description');
  assert.equal(written.description.document.content.filter(block=>block.type==='taskList').length,1);
  assert.equal(written.dueDate,'2026-01-09');

  await rejects(source.writeBack!(project,story,{description:documented({type:'doc',version:1,content:edited.content.slice(0,-1)})}),
    'invalid-response','an edited checklist is a ClickUp record of its own');
  await source.writeBack!(project,other,{description:described(''),dueDate:'2026-02-01'});
  assert.deepEqual(state.writes.at(-1)?.body,{description:' ',due_date:Date.parse('2026-02-01T12:00:00.000Z'),due_date_time:false},
    'an empty description is cleared with a space and a new due date has no time');
  await source.writeBack!(project,story,{dueDate:null});
  assert.deepEqual(state.writes.at(-1)?.body,{due_date:null});
});

test(docs+'updatetask writes to an archived task, which Taskcup keeps as an ordinary issue',async t=>{
  const {source,state}=await setup(t);
  state.edits.set(ids.other,{archived:true});
  await source.writeBack!(project,other,{dueDate:'2027-03-01'});
  assert.equal(state.writes.at(-1)?.path,'/task/'+ids.other);
});

test(docs+'gettask checklists take part in the compared description',async t=>{
  const {source}=await setup(t);
  const compared=async()=>{
    const task=await source.readIssue!(project,story,context);
    assert.ok(task.availability==='available');
    return remoteFingerprints(task).description;
  };
  const before=await compared();
  const item=checklist.items[1]!;
  item.resolved=true;
  t.after(()=>{item.resolved=false;});
  assert.notEqual(await compared(),before,'an item resolved in ClickUp is a source edit of the description');
});

test(docs+'updatetask reports a refused write and keeps a revoked token apart',async t=>{
  const {source,state}=await setup(t);
  assert.equal(source.checkWriteAccess,undefined,'ClickUp v2 has no permission check before a write');
  state.writeDenied=true;
  await rejects(source.writeBack!(project,story,{title:'No permission'}),'write-denied');
  state.revoked=true;
  await rejects(source.writeBack!(project,story,{title:'Revoked token'}),'authorization');
  assert.deepEqual(state.writes,[]);
});

test(docs+'rate-limits applies to writes',async t=>{
  const {source,state}=await setup(t);
  state.status=429;
  await assert.rejects(source.writeBack!(project,story,{title:'Later'}),error=>error instanceof SourceFailure && error.reason==='retry'
    && error.retryAfterMs!>=15_000 && error.retryAfterMs!<=18_000);
  state.retryAfter='3';
  await rejects(source.writeBack!(project,story,{title:'Later'}),'retry',3_000);
  assert.deepEqual(state.writes,[]);
});
