import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ProjectSyncPreview} from '@taskcup/shared';
import {roadmap} from './fixtures/project-source-github';
import {changeIssue,iterationField,iterationValue,next,projectValues,reported,setup,sprintRows,transfer,withIssueFields} from './fixtures/project-sync-github';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

const limited={data:null,errors:[{type:'RESOURCE_LIMITS_EXCEEDED',message:'Resource limits for this query exceeded.'}]};
const values=[['Estimate','3'],['Status','In review']];
const projects=['unread-source','source','catalogue',['GitHub Projects']];

// https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api#resource-limitations
test('a first transfer that could not read GitHub Projects says so and brings them once they can be read',async t=>{
  const result=await transfer(t,({remote:{state}})=>{
    state.answer=query=>query.includes('projectsV2(')?limited:undefined;
  });
  assert.deepEqual(await projectValues(result),[]);
  assert.deepEqual(await reported(result,'unread-source'),[projects]);
  result.remote.state.answer=undefined;
  await next(result);
  assert.deepEqual(await projectValues(result),values,'the issues are read again without a change on GitHub');
  assert.deepEqual(await reported(result,'unread-source'),[]);
});

test('a token without access to GitHub Projects is named in the report',async t=>{
  const result=await transfer(t,({remote:{state}})=>{
    state.graphqlErrors=[{type:'INSUFFICIENT_SCOPES',message:'Your token has not been granted the required scopes'}];
  });
  assert.deepEqual(await reported(result,'unread-source'),[projects]);
});

const week={id:'a1b2c3d4',title:'Iteration 1',startDate:'2024-12-01',duration:14};
for (const [name,nodes] of [['a project list',null],['one project',[null]]] as const) test('a GitHub answer without '+name+' keeps the fields, values and sprints transferred before',async t=>{
  const result=await transfer(t,({remote:{state}})=>{
    state.boards[0]!.fields.push(iterationField('PVTIF_sprint',[],[week]));
    state.items[2]![0]!.values.push(iterationValue('PVTIF_sprint',week));
  }),{state}=result.remote;
  state.answer=query=>query.includes('projectsV2(')?{data:{repository:{visibility:'PRIVATE',projectsV2:{nodes,pageInfo:{hasNextPage:false,endCursor:null}}}}}:undefined;
  state.items[2]![0]!.values=[];
  await changeIssue(result);
  assert.deepEqual(await projectValues(result),values);
  assert.deepEqual(await sprintRows(result),[{name:'Iteration 1',members:[2]}]);
  assert.deepEqual(await reported(result,'unread-source'),[projects]);
  state.answer=undefined;
  await next(result);
  assert.deepEqual(await projectValues(result),[],'a list read in full is trusted again');
  assert.deepEqual(await sprintRows(result),[{name:'Iteration 1',members:[]}]);
  assert.deepEqual(await reported(result,'unread-source','unread-field'),[]);
});

// https://docs.github.com/en/graphql/reference/projects#projectv2itemconnection: nodes, and every node among them, can be null.
for (const [name,nodes] of [['one item',[null]],['the items',null]] as const) test('an issue whose answer lacks '+name+' of its projects keeps its values and is read again',async t=>{
  const result=await transfer(t),{state}=result.remote;
  let broken=2;
  state.answer=(query,_variables,reply)=>{
    if (!query.includes('projectItems(') || broken--<=0) return;
    const answer=structuredClone(reply()) as {data:{repository:Record<string,unknown>}};
    for (const alias of Object.keys(answer.data.repository)) if (/^i\d+$/u.test(alias))
      answer.data.repository[alias]={projectItems:{nodes,pageInfo:{hasNextPage:false,endCursor:null}}};
    return answer;
  };
  state.items[2]![0]!.values=[{number:8,field:{id:'PVTF_estimate'}}];
  await changeIssue(result);
  assert.ok(broken<0,'the issue was read again');
  assert.deepEqual(await projectValues(result),[['Estimate','8']],'the next read brings what the first one could not');
  assert.deepEqual(await reported(result,'unread-field'),[]);
});

test('an issue whose projects GitHub keeps failing to read stays in the report with the values transferred before',async t=>{
  const result=await transfer(t),{state}=result.remote;
  state.answer=query=>query.includes('projectItems(')?limited:undefined;
  state.items[2]![0]!.values=[];
  state.drafts.find(draft=>draft.number===2)!.updated=new Date().toISOString();
  await result.wake();
  await until(async()=>(await reported(result,'unread-field')).length || undefined,'The report does not name the values',20_000);
  assert.deepEqual(await reported(result,'unread-field'),[['unread-field','issue','2',['Roadmap: Status','Roadmap: Estimate']]]);
  assert.deepEqual(await projectValues(result),values);
});

// https://docs.github.com/en/issues/planning-and-tracking-with-projects/managing-your-project/adding-your-project-to-a-repository
test('a project that holds issues without being linked to the repository is named until it is linked',async t=>{
  const result=await transfer(t,({remote:{state}})=>{
    state.boards.push({...roadmap(),id:'PVT_80',number:8,title:'Delivery',linked:false,fields:[{id:'PVTF_weight',name:'Weight',dataType:'NUMBER'}]});
    state.items[2]!.push({id:'PVTI_80',values:[{number:8,field:{id:'PVTF_weight'}}]});
  }),{state}=result.remote;
  assert.deepEqual(await reported(result,'unlinked-project'),[['unlinked-project','issue','2',['Delivery']]]);
  assert.deepEqual(await projectValues(result),values);
  delete state.boards[1]!.linked;
  await next(result);
  assert.deepEqual(await reported(result,'unlinked-project'),[]);
  const {rows}=await result.f.db.pool.query(`SELECT v.value FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id WHERE d.name='Delivery: Weight'`);
  assert.deepEqual(rows,[{value:8}],'linking the project is enough: the issue did not change');
});

test('the preview opens when GitHub answers without a list of projects',async t=>{
  const {f,remote,path,selection}=await setup(t);
  remote.state.answer=query=>query.includes('projectsV2(')?{data:{repository:{visibility:'PRIVATE',projectsV2:{nodes:null,pageInfo:{hasNextPage:false,endCursor:null}}}}}:undefined;
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,path+'/preview','POST',selection),200);
  assert.deepEqual(preview.problems.filter(row=>row.reason==='unread-source'),[{reason:'unread-source',count:1}]);
});

// https://docs.github.com/en/graphql/guides/forming-calls-with-graphql: an error names the path of the part it left null.
type Values={data:{repository:Record<string,{projectItems:{nodes:{fieldValues:{nodes:Record<string,unknown>[]}}[]}}>}};
for (const [name,path,broken] of [
  ['who sees the field behind it',['issueFieldValue','field'],0],['its content',['number'],5],['the field it belongs to',['field'],5],
] as const) test('a value GitHub returned without '+name+' stays as transferred before and is read again',async t=>{
  const result=await transfer(t,withIssueFields),{state}=result.remote;
  const before=await projectValues(result);
  assert.deepEqual(before.map(([field])=>field),['Arrival','Docks','Effort','Estimate','Note','Risk']);
  state.answer=(query,_variables,reply)=>{
    const alias=/(i\d+):issue\(number:2\)/u.exec(query)?.[1];
    if (!alias) return;
    const answer=structuredClone(reply()) as Values;
    const row=answer.data.repository[alias]!.projectItems.nodes[0]!.fieldValues.nodes[broken]!;
    const holder=(path.length>1?row[path[0]]:row) as Record<string,unknown>;
    holder[path.at(-1)!]=null;
    return {...answer,errors:[{type:'INTERNAL',message:'Something went wrong while executing your query',
      path:['repository',alias,'projectItems','nodes',0,'fieldValues','nodes',broken,...path]}]};
  };
  state.drafts.find(draft=>draft.number===2)!.updated=new Date().toISOString();
  await result.wake();
  await until(async()=>(await reported(result,'unread-field')).length || undefined,'The report does not name the value',20_000);
  assert.deepEqual(await projectValues(result),before);
  state.answer=undefined;
  await result.f.db.pool.query('UPDATE peer_project_issue_retries SET ready_at=clock_timestamp()');
  await next(result);
  assert.deepEqual(await projectValues(result),before);
  assert.deepEqual(await reported(result,'unread-field'),[]);
});

test('a field stays open while GitHub cannot tell who sees it',async t=>{
  const result=await transfer(t,withIssueFields),{state}=result.remote;
  const before=await projectValues(result),index=state.boards[0]!.fields.findIndex(field=>field.id==='PVTF_note');
  state.answer=(query,_variables,reply)=>{
    if (!query.includes('projectsV2(')) return;
    const answer=structuredClone(reply()) as {data:{repository:{projectsV2:{nodes:{fields:{nodes:{issueField:unknown}[]}}[]}}}};
    answer.data.repository.projectsV2.nodes[0]!.fields.nodes[index]!.issueField=null;
    return {...answer,errors:[{type:'INTERNAL',message:'Something went wrong while executing your query',path:['repository','projectsV2','nodes',0,'fields','nodes',index,'issueField']}]};
  };
  await changeIssue(result);
  assert.deepEqual(await projectValues(result),before);
  assert.deepEqual(await reported(result,'closed-field','unread-source'),[['unread-source','source','catalogue',['Roadmap']]]);
  state.answer=undefined;
  await next(result);
  assert.deepEqual(await projectValues(result),before);
  assert.deepEqual(await reported(result,'closed-field','unread-source'),[]);
});

// https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api
test('an issue that never fits into the limit is transferred without the rest of its fields, named in the report, and completed later',async t=>{
  const context=await setup(t),{state}=context.remote,{f,path,selection}=context;
  const board=state.boards[0]!,item=state.items[2]![0]!;
  for (let index=0;index<40;index++) {
    board.fields.push({id:'PVTF_w'+index,name:'Weight '+index,dataType:'NUMBER'});
    item.values.push({number:index,field:{id:'PVTF_w'+index}});
  }
  state.answer=query=>query.includes('node(') && query.includes('fieldValues(')?{status:502}:undefined;
  const started=await response<{pass:{projectId:string}}>(await f.request(f.admin,path+'/start','POST',{...selection,confirmUnrestricted:true,
    mapping:{types:{},statuses:{},priorities:{},people:{}}}),200);
  const issues=async()=>(await f.db.pool.query<{number:number}>('SELECT number FROM issues WHERE project_id=$1 ORDER BY number',[started.pass.projectId])).rows.map(row=>row.number);
  await until(async()=>(await issues()).length===4 || undefined,'The issues after it are not transferred',25_000);
  assert.deepEqual(await issues(),[1,2,3,5]);
  const [row]=await reported(context,'unread-field');
  assert.deepEqual(row?.slice(0,3),['unread-field','issue','2']);
  assert.ok((row![3] as string[]).includes('Roadmap: Weight 39'));
  state.answer=undefined;
  await f.db.pool.query('UPDATE peer_project_issue_retries SET ready_at=clock_timestamp()');
  await context.idle();
  const {rows}=await f.db.pool.query("SELECT v.value FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id WHERE d.name='Roadmap: Weight 39'");
  assert.deepEqual(rows,[{value:39}]);
  assert.deepEqual(await reported(context,'unread-field'),[]);
});
