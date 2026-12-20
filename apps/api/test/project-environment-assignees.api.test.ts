import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SourceEnvironment,SourceField,SourceIssueEnvironment} from '../src/modules/peer-sync/project-environment';
import {assigneeWriterFixture} from './fixtures/project-sync-assignees';
import {PassSource,sourceIssue} from './fixtures/project-sync-pass';

const assignees:SourceField={id:'other-assignees',name:'Other assignees',kind:'people',multiple:true,global:false,service:'assignees'};
const caption:SourceField={id:'caption',name:'Этикетка',kind:'text',global:false};
const person=(id:string,name:string)=>({id,name,active:true});
const mapped=person('account-81','Кладовщик'),twin=person('account-82','Кладовщик (старая запись)'),stranger=person('account-90','Экспедитор');

function setup(fields:SourceField[]|undefined,environments:(SourceIssueEnvironment|undefined)[]) {
  return Object.assign(new PassSource(environments.length),{
    capabilities:{changes:'cursor' as const,webhooks:false,writeBack:false,environment:['statuses' as const,'types' as const,'fields' as const]},
    environment:async():Promise<SourceEnvironment>=>({fields,types:[{id:'t',name:'Task',level:'standard'}],
      statuses:[{id:'s',name:'To Do',category:'todo'}]}),
    issue:(n:number)=>({...sourceIssue(n),environment:environments[n-1]}),
  });
}

test('assignees beyond the first keep the other field values of an issue whose fields could not be read',async t=>{
  const source=setup([assignees,caption],[{fields:{caption:'Паллета 7'},otherAssignees:[mapped,twin,stranger]},{fields:{caption:'Паллета 8'}}]);
  const f=await assigneeWriterFixture(t,source,[mapped.id,twin.id]);
  assert.deepEqual(await f.values(),[[1,'Other assignees',[f.admin.id]],[1,'Этикетка','Паллета 7'],[2,'Этикетка','Паллета 8']],
    'two source accounts of one person are one assignee');
  assert.deepEqual(await f.named(),[['30001',[stranger.name]]]);
  source.changeItems=[{...sourceIssue(1),environment:{}},{...sourceIssue(2),environment:{otherAssignees:[mapped]}}];
  await f.wake();
  await f.eventually(async()=>assert.deepEqual(await f.values(),[[1,'Этикетка','Паллета 7'],[2,'Other assignees',[f.admin.id]],[2,'Этикетка','Паллета 8']]));
  assert.deepEqual(await f.named(),[]);
});

test('a local edit of the assignee field wins over the source and is reported',async t=>{
  const source=setup([assignees],[{otherAssignees:[mapped]}]);
  const f=await assigneeWriterFixture(t,source,[mapped.id]);
  await f.db.pool.query('DELETE FROM customfield_values WHERE field_id IN (SELECT id FROM customfield_definitions WHERE name=$1)',[assignees.name]);
  source.changeItems=[{...sourceIssue(1),title:'Поставка сдвинута',environment:{otherAssignees:[mapped,stranger]}}];
  await f.wake();
  await f.eventually(async()=>assert.deepEqual((await f.reasons('30001')),['conflict']));
  assert.deepEqual(await f.values(),[]);
});

test('a source without the field names its extra assignees, and a field the person skipped is not reported',async t=>{
  const unsupported=await assigneeWriterFixture(t,setup(undefined,[{otherAssignees:[mapped,stranger]}]),[mapped.id]);
  assert.deepEqual(await unsupported.named(),[['30001',[mapped.name,stranger.name]]]);
});

test('a skipped assignee field is a choice, not a loss',async t=>{
  const f=await assigneeWriterFixture(t,setup([assignees],[{otherAssignees:[stranger]}]),[],{'other-assignees':'skip'});
  assert.deepEqual(await f.named(),[]);
  assert.deepEqual(await f.values(),[]);
});
