import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {documentToText,type RichDocument} from '@taskcup/shared';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {connectAsanaProjectSource} from '../src/modules/peer-sync/providers/asana-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {asanaProjectFixture,count,docs,ship,sourceProject,tape} from './fixtures/project-source-asana';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';
import {described,documented} from './fixtures/source-description';

const context={projectKey:sourceProject.key};
const identity=(gid:string)=>({id:gid,key:sourceProject.key+'_'+gid+'-1'});
async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const fixture=await asanaProjectFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:fixture.base,provider:'asana',version:1,available:true,oauthPeerId:null};
  const source=await connectAsanaProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token:'fixture-token'},new AbortController().signal);
  return {source,...fixture};
}
const rejects=(promise:Promise<unknown>,reason:SourceFailure['reason'],detail?:number|string)=>
  assert.rejects(promise,error=>error instanceof SourceFailure && error.reason===reason && (typeof detail!=='number' || error.retryAfterMs===detail),
    typeof detail==='string'?detail:undefined);
const document:RichDocument={type:'doc',version:1,content:[
  {type:'heading',attrs:{level:2},content:[{type:'text',text:'План'}]},
  {type:'paragraph',content:[{type:'text',text:'Сверить '},{type:'text',text:'накладные',marks:[{type:'strong'}]},{type:'text',text:' и '},
    {type:'text',text:'таблицу',marks:[{type:'link',attrs:{href:'https://example.test/sheet'}}]}]},
  {type:'bulletList',content:[{type:'listItem',content:[{type:'paragraph',content:[{type:'text',text:'пломбы'}]}]},
    {type:'listItem',content:[{type:'paragraph',content:[{type:'text',text:'паллеты'}]}]}]},
  {type:'paragraph',content:[{type:'text',text:'a < b & "c"'}]},
]};
const html='<body><h2>План</h2>\nСверить <strong>накладные</strong> и <a href="https://example.test/sheet">таблицу</a>\n'+
  '<ul><li>пломбы</li><li>паллеты</li></ul>\na &lt; b &amp; &quot;c&quot;</body>';

test(docs+'updatetask receives the name, rich text html_notes and the due date',async t=>{
  const {source,state}=await setup(t);
  assert.equal(source.capabilities.writeBack,'source');
  assert.deepEqual(source.capabilities.writableFields,['title','description','dueDate']);
  await source.writeBack!(sourceProject,identity(ship.gid),{title:'Ship pallets on Friday',
    description:documented(document),dueDate:'2025-02-14'});
  assert.deepEqual(state.writes,[{method:'PUT',path:'/tasks/'+ship.gid,
    body:{data:{name:'Ship pallets on Friday',html_notes:html,due_on:'2025-02-14'}}}]);
  const written=await source.readIssue!(sourceProject,identity(ship.gid),context);
  assert.ok(written.availability==='available');
  assert.equal(written.title,'Ship pallets on Friday');
  assert.equal(written.description.text,documentToText(document),'html_notes reads back as the written document');
  assert.equal(written.dueDate,'2025-02-14');

  await source.writeBack!(sourceProject,identity(ship.gid),{description:described('Plain <text> & more')});
  assert.deepEqual(state.writes.at(-1)?.body,{data:{html_notes:'<body>Plain &lt;text&gt; &amp; more</body>'}});
  state.tasks=state.tasks.map(row=>row.gid===tape.gid?{...row,due_on:'2025-02-01',due_at:'2025-02-01T15:30:00.000Z'}:row);
  await source.writeBack!(sourceProject,identity(tape.gid),{dueDate:'2025-02-03'});
  assert.deepEqual(state.writes.at(-1)?.body,{data:{due_at:'2025-02-03T15:30:00.000Z'}},'a due time stays on the new day');
  state.tasks=state.tasks.map(row=>row.gid===tape.gid?{...row,due_on:'2025-03-11',due_at:'2025-03-10T22:00:00.000Z'}:row);
  await source.writeBack!(sourceProject,identity(tape.gid),{dueDate:'2025-03-15'});
  assert.deepEqual(state.writes.at(-1)?.body,{data:{due_at:'2025-03-14T22:00:00.000Z'}},
    'a due time at 01:00 in UTC+3 is on 11 March in Asana, so 15 March is four days later, not 15 March in UTC');
  await source.writeBack!(sourceProject,identity(tape.gid),{dueDate:null});
  assert.deepEqual(state.writes.at(-1)?.body,{data:{due_at:null}});
  await source.writeBack!(sourceProject,identity(count.gid),{dueDate:null});
  assert.deepEqual(state.writes.at(-1)?.body,{data:{due_on:null}});

  const mentioned=await source.readIssue!(sourceProject,identity(count.gid),context);
  assert.ok(mentioned.availability==='available' && mentioned.description.document);
  const writes=state.writes.length;
  await rejects(source.writeBack!(sourceProject,identity(count.gid),{description:documented(mentioned.description.document)}),'invalid-response','notes with a user mention or an inline image are not replaced');
  assert.equal(state.writes.length,writes);
});

test(docs+'getmemberships decides whether writes are allowed and updatetask reports a refused write',async t=>{
  const {source,state}=await setup(t);
  await source.checkWriteAccess!(sourceProject);
  state.accessLevel='admin';
  await source.checkWriteAccess!(sourceProject);
  state.accessLevel=null;
  await source.checkWriteAccess!(sourceProject);
  state.accessLevel='commenter';
  await rejects(source.checkWriteAccess!(sourceProject),'write-denied','a commenter cannot edit tasks');
  state.accessLevel='viewer';
  await rejects(source.checkWriteAccess!(sourceProject),'write-denied');
  state.writeDenied=true;
  await rejects(source.writeBack!(sourceProject,identity(ship.gid),{title:'No permission'}),'write-denied');
  state.failure={status:401};
  await rejects(source.writeBack!(sourceProject,identity(ship.gid),{title:'Revoked token'}),'authorization');
  assert.deepEqual(state.writes,[]);
});

test('https://developers.asana.com/docs/rate-limits applies to writes',async t=>{
  const {source,state}=await setup(t);
  state.failure={status:429,retryAfter:'30'};
  await rejects(source.writeBack!(sourceProject,identity(ship.gid),{title:'Later'}),'retry',30_000);
  assert.deepEqual(state.writes,[]);
});
