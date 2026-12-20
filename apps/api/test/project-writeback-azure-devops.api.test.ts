import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {documentToHtml,markdownToDocument} from '@taskcup/shared';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {connectAzureDevOpsProjectSource} from '../src/modules/peer-sync/providers/azure-devops-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {azureDevOpsFixture,azureProject,organization,token,types} from './fixtures/project-source-azure-devops';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';
import {described,documented} from './fixtures/source-description';

const docs='https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/update?view=azure-devops-rest-6.0';
const project={id:azureProject.id,key:'FF',name:azureProject.name};
const context={projectKey:project.key};
const epic={id:'101',key:'FF-101'},issue={id:'102',key:'FF-102'},task={id:'103',key:'FF-103'};

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const fixture=await azureDevOpsFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,provider:'azure-devops',baseUrl:fixture.base,version:1,available:true,oauthPeerId:null};
  const source=await connectAzureDevOpsProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal);
  return {source,state:fixture.state};
}
const rejects=(promise:Promise<unknown>,reason:SourceFailure['reason'],detail?:number|string)=>
  assert.rejects(promise,error=>error instanceof SourceFailure && error.reason===reason && (typeof detail!=='number' || error.retryAfterMs===detail),
    typeof detail==='string'?detail:undefined);

test(docs+' sends a JSON Patch guarded by the revision',async t=>{
  const {source,state}=await setup(t);
  assert.equal(source.capabilities.writeBack,'source');
  assert.deepEqual(source.capabilities.writableFields,['title','description','dueDate']);
  const document=markdownToDocument('Сверить **накладные**');
  await source.writeBack!(project,issue,{title:'Пересчитать запас к пятнице',description:documented(document),dueDate:'2025-02-10'});
  assert.deepEqual(state.patches,[{path:'/'+organization+'/'+azureProject.id+'/_apis/wit/workitems/102',query:'?api-version=6.0',
    contentType:'application/json-patch+json',operations:[{op:'test',path:'/rev',value:7},
      {op:'add',path:'/fields/System.Title',value:'Пересчитать запас к пятнице'},
      {op:'add',path:'/fields/System.Description',value:documentToHtml(document)},
      {op:'add',path:'/fields/Microsoft.VSTS.Scheduling.DueDate',value:'2025-02-10T00:00:00.000Z'}]}],'the due moment moves by whole days');
  const written=await source.readIssue!(project,issue,context);
  assert.ok(written.availability==='available');
  assert.deepEqual([written.title,written.description.text,written.dueDate],['Пересчитать запас к пятнице','Сверить накладные','2025-02-10']);

  await source.writeBack!(project,issue,{dueDate:null});
  assert.deepEqual(state.patches.at(-1)?.operations,[{op:'test',path:'/rev',value:8},{op:'remove',path:'/fields/Microsoft.VSTS.Scheduling.DueDate'}]);
  const cleared=await source.readIssue!(project,issue,context);
  assert.ok(cleared.availability==='available');
  assert.equal(cleared.dueDate,null);
});

test(docs+' fills the fields the work item type defines',async t=>{
  const {source,state}=await setup(t);
  await source.writeBack!(project,epic,{description:described('a < b\nвторая'),dueDate:'2025-03-01'});
  assert.deepEqual(state.patches[0]?.operations,[{op:'test',path:'/rev',value:2},
    {op:'add',path:'/fields/System.Description',value:'<p>a &lt; b<br>вторая</p>'},
    {op:'add',path:'/fields/Microsoft.VSTS.Scheduling.TargetDate',value:'2025-03-01T11:00:00.000Z'}],
    'an Epic plans with Target Date, and a new date takes 11:00 UTC: its nearest UTC midnight is that day, as from UTC-11 to UTC+12');
  const written=await source.readIssue!(project,epic,context);
  assert.ok(written.availability==='available');
  assert.deepEqual([written.description.text,written.dueDate],['a < b\nвторая','2025-03-01']);

  await rejects(source.writeBack!(project,task,{dueDate:'2025-03-01'}),'invalid-response','a Task has no date field');
  assert.equal(state.patches.length,1,'nothing is sent when a field cannot be stored');
});

test(docs+' writes the text of a Bug to Repro Steps, the field its form shows',async t=>{
  const {source,state}=await setup(t);
  const bugType={...types[2]!,name:'Bug',referenceName:'Microsoft.VSTS.WorkItemTypes.Bug',
    fields:[...types[2]!.fields,{...types[2]!.fields.at(-1)!,referenceName:'Microsoft.VSTS.TCM.ReproSteps',name:'Repro Steps'}]};
  types.push(bugType as typeof types[number]);
  t.after(()=>{types.splice(types.indexOf(bugType as typeof types[number]),1);});
  const task=state.items.find(item=>item.id===103)!;
  state.items.push({...task,id:105,rev:1,fields:{...task.fields,'System.Id':105,'System.WorkItemType':'Bug','System.Title':'Сканер не читает этикетки'},relations:[]});
  await source.writeBack!(project,{id:'105',key:'FF-105'},{description:described('Отсканировать **этикетку** со второй полки')});
  assert.deepEqual(state.patches.at(-1)?.operations,[{op:'test',path:'/rev',value:1},
    {op:'add',path:'/fields/Microsoft.VSTS.TCM.ReproSteps',value:'<p>Отсканировать <strong>этикетку</strong> со второй полки</p>'}],
    'Description is hidden on the Bug form, and the reader falls back to Repro Steps');
});

test(docs+' reports a refused write, a revoked token and a throttled service',async t=>{
  const {source,state}=await setup(t);
  state.writeStatus=403;
  await rejects(source.writeBack!(project,issue,{title:'Без права записи'}),'write-denied');
  state.writeStatus=401;
  await rejects(source.writeBack!(project,issue,{title:'Отозванный токен'}),'authorization');
  state.writeStatus=429;
  await rejects(source.writeBack!(project,issue,{title:'Позже'}),'retry',17_000);
  state.writeStatus=200;
  state.items.find(item=>item.id===102)!.rev=9;
  await source.writeBack!(project,issue,{title:'После чужой правки'});
  assert.equal(state.patches.at(-1)?.operations[0]?.value,9,'each write tests the revision it has just read');
});

test(docs+' writes only over the revision the merge has read',async t=>{
  const {source,state}=await setup(t);
  const item=state.items.find(row=>row.id===102)!;
  const read=await source.readIssue!(project,issue,{...context,merging:true});
  assert.ok(read.availability==='available');
  assert.equal(read.merge?.revision,'7');
  item.rev++;
  item.fields['System.Description']='<p>Final count: 42 pallets</p>';
  await rejects(source.writeBack!(project,issue,{description:described('Recount on Friday')},'7'),'retry');
  assert.deepEqual([item.fields['System.Description'],state.patches.length],['<p>Final count: 42 pallets</p>',0]);
  assert.equal((await source.writeBack!(project,issue,{title:'Recount the stock'},'8'))?.revision,'9','the next request of the same turn continues from here');
  await source.writeBack!(project,issue,{dueDate:'2025-02-10'},'9');
  assert.equal(item.rev,10);
});
