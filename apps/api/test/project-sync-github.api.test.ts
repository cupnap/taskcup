import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {ProjectSyncReportPage} from '@taskcup/shared';
import {courier,planner,project,served,user} from './fixtures/project-source-github';
import {changeIssue,issueFieldValue,projectValues,reported,setup,transfer,withIssueFields} from './fixtures/project-sync-github';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

test('a GitHub repository becomes a Taskcup project with epics, sub-issues, comments, labels and milestones',async t=>{
  const {f,projectId}=await transfer(t);
  const {rows:[local]}=await f.db.pool.query('SELECT key FROM projects WHERE id=$1',[projectId]);
  assert.equal(local?.key,project.key);
  const {rows}=await f.db.pool.query(`SELECT i.number,c.level,p.number AS parent,s.category,i.labels,i.author_id=$2 AS mapped
    FROM issues i JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id
    JOIN issue_statuses s ON s.id=i.status_id LEFT JOIN issues p ON p.id=i.parent_id WHERE i.project_id=$1 ORDER BY i.number`,[projectId,f.member.id]);
  assert.deepEqual(rows,[
    {number:1,level:'epic',parent:null,category:'todo',labels:['stock'],mapped:true},
    {number:2,level:'standard',parent:1,category:'todo',labels:[],mapped:true},
    {number:3,level:'subtask',parent:2,category:'done',labels:[],mapped:true},
    {number:5,level:'standard',parent:null,category:'done',labels:[],mapped:true},
  ]);
  const {rows:comments}=await f.db.pool.query(`SELECT c.body FROM issue_comments c JOIN issues i ON i.id=c.issue_id
    WHERE i.project_id=$1 AND i.number=2 ORDER BY c.created_at,c.id`,[projectId]);
  assert.equal(comments.length,2);
  const {rows:releases}=await f.db.pool.query(`SELECT i.number,v.name FROM release_versions v JOIN release_issue_versions m ON m.version_id=v.id
    JOIN issues i ON i.id=m.issue_id WHERE i.project_id=$1 AND m.field='fixVersions' ORDER BY i.number`,[projectId]);
  assert.deepEqual(releases,[{number:1,name:'Зимняя поставка'},{number:2,name:'Зимняя поставка'}]);
});

test('changes made on GitHub after the transfer reach Taskcup in the next window',async t=>{
  const {f,remote,projectId,wake,idle}=await transfer(t);
  const draft=remote.state.drafts.find(row=>row.number===5)!;
  draft.title='Списать брак повторно';
  draft.state='open';
  draft.reason='reopened';
  draft.updated='2025-01-18T15:35:00Z';
  remote.state.drafts.push({number:6,title:'Новая поставка',body:'Принять *утром*',parent:1,updated:'2025-01-18T15:36:00Z'});
  const before=remote.state.requests.length;
  await wake();
  await until(async()=>{
    const {rows}=await f.db.pool.query<{number:number;title:string;category:string;parent:number|null}>(`SELECT i.number,i.title,s.category,p.number AS parent
      FROM issues i JOIN issue_statuses s ON s.id=i.status_id LEFT JOIN issues p ON p.id=i.parent_id
      WHERE i.project_id=$1 AND i.number IN (5,6) ORDER BY i.number`,[projectId]);
    return rows.length===2 && rows[0]?.title===draft.title?rows:undefined;
  },'GitHub changes did not arrive',30_000).then(rows=>assert.deepEqual(rows,[
    {number:5,title:'Списать брак повторно',category:'todo',parent:null},{number:6,title:'Новая поставка',category:'todo',parent:1},
  ]));
  const windows=remote.state.requests.slice(before).filter(r=>r.path.endsWith('/issues')).map(r=>r.query.get('since'));
  assert.ok(windows.includes(new Date(Date.parse(served)-120_000).toISOString().replace('.000Z','Z')),
    'catch-up reads from the previous window on the GitHub clock: '+windows.join(', '));
  await idle();
});

// https://docs.github.com/en/rest/issues/assignees: up to 10 people can be assigned to one issue.
test('every assignee of a GitHub issue reaches Taskcup or is named in the transfer report',async t=>{
  const lead=user('dock-lead',5103);
  const {f,remote,projectId,preview,path,wake,idle}=await transfer(t,({f,remote})=>{
    remote.state.drafts.find(row=>row.number===1)!.assignees=[planner,courier,lead];
    return {[String(courier.id)]:f.admin.id};
  });
  assert.deepEqual(preview.fields?.filter(field=>field.id==='other-assignees').map(({kind,used,action})=>[kind,used,action]),[['users',1,'create']]);
  const assigned=async()=>(await f.db.pool.query<{number:number;name:string;value:string[]}>(`SELECT i.number,d.name,v.value FROM customfield_values v
    JOIN customfield_definitions d ON d.id=v.field_id AND d.kind='users' JOIN issues i ON i.id=v.issue_id WHERE i.project_id=$1 ORDER BY i.number`,[projectId])).rows;
  assert.deepEqual(await assigned(),[{number:1,name:'Other assignees',value:[f.admin.id]}]);
  const named=async()=>(await response<ProjectSyncReportPage>(await f.request(f.admin,path+'/report?remoteProject='+project.id),200))
    .items.filter(row=>row.reason==='other-assignees').map(row=>[row.issueKey,row.values]);
  assert.deepEqual(await named(),[['WAREHOUSE-1',['dock-lead']]],'a person without a Taskcup account is named with the issue');
  const csv=await (await f.request(f.admin,path+'/report.csv?remoteProject='+project.id)).text();
  assert.match(csv,/other-assignees,issue,1,WAREHOUSE-1,.*dock-lead/u);

  const draft=remote.state.drafts.find(row=>row.number===1)!;
  draft.assignees=[planner];
  draft.updated='2025-01-18T15:40:00Z';
  await wake();
  await until(async()=>(await assigned()).length?undefined:true,'a removed assignee stayed in Taskcup',30_000);
  await idle();
  assert.deepEqual(await named(),[],'the report follows the source');
});

const day=(offset:number)=>new Date(Date.now()+offset*86_400_000).toISOString().slice(0,10);
// https://docs.github.com/public/fpt/schema.docs.graphql: ProjectV2IterationFieldConfiguration keeps finished iterations apart.
test('the iteration field of the leading GitHub project becomes sprints and other iteration fields stay fields',async t=>{
  const past={id:'a1b2c3d4',title:'Iteration 1',startDate:day(-20),duration:14},current={id:'b2c3d4e5',title:'Iteration 2',startDate:day(-6),duration:14};
  const next={id:'c3d4e5f6',title:'Iteration 3',startDate:day(8),duration:14},wave={id:'d4e5f6a7',title:'Wave 4',startDate:day(-2),duration:7};
  const {f,projectId,preview,path}=await transfer(t,({f,remote:{state}})=>{
    const field=(id:string,name:string,iterations:typeof past[],completedIterations:typeof past[]=[])=>
      ({id,name,dataType:'ITERATION',configuration:{duration:14,startDay:1,iterations,completedIterations}});
    const value=(id:string,row:typeof past)=>({iterationId:row.id,title:row.title,field:{id}});
    state.boards=[{id:'PVT_90',number:9,title:'Campaign',closed:false,public:false,fields:[field('PVTIF_wave','Wave',[wave])]},
      {...state.boards[0]!,fields:[...state.boards[0]!.fields,field('PVTIF_sprint','Sprint',[current,next],[past])]},
      {id:'PVT_20',number:2,title:'Old plan',closed:true,public:false,fields:[field('PVTIF_old','Sprint',[],[{...past,id:'e5f6a7b8'}])]}];
    state.items={1:[{id:'PVTI_1',values:[value('PVTIF_sprint',current)]}],
      2:[{id:'PVTI_2',values:[value('PVTIF_sprint',current)]},{id:'PVTI_2W',values:[value('PVTIF_wave',wave)]}],
      3:[{id:'PVTI_3',values:[value('PVTIF_sprint',current)]}],5:[{id:'PVTI_5',values:[value('PVTIF_sprint',past)]}]};
    return {[String(planner.id)]:f.admin.id};
  });
  assert.deepEqual([preview.counts.sprints,preview.fields?.find(field=>field.id==='PVTIF_sprint')?.action,preview.fields?.find(field=>field.id==='PVTIF_sprint')?.used],[3,'service',4]);
  const {rows:sprints}=await f.db.pool.query(`SELECT s.name,s.status,s.start_date::text AS start,s.end_date::text AS "end",
    array(SELECT i.number FROM board_imported_sprint_members m JOIN issues i ON i.id=m.issue_id WHERE m.sprint_id=s.id ORDER BY i.number) AS issues,
    array(SELECT i.number FROM issues i WHERE i.board_sprint_id=s.id) AS planned FROM board_sprints s WHERE s.project_id=$1 ORDER BY s.start_date`,[projectId]);
  assert.deepEqual(sprints,[{name:'Iteration 1',status:'completed',start:day(-20),end:day(-7),issues:[5],planned:[]},
    {name:'Iteration 2',status:'active',start:day(-6),end:day(7),issues:[2],planned:[2]},{name:'Iteration 3',status:'planned',start:day(8),end:day(21),issues:[],planned:[]}]);
  const {rows:fields}=await f.db.pool.query<{name:string;number:number|null;value:string|null}>(`SELECT d.name,i.number,o.option->>'name' AS value FROM peer_project_environment_refs r
    JOIN customfield_definitions d ON d.id=r.local_id LEFT JOIN customfield_values v ON v.field_id=d.id LEFT JOIN issues i ON i.id=v.issue_id
    LEFT JOIN LATERAL (SELECT option FROM jsonb_array_elements(to_jsonb(d.options)) option WHERE option->'id'=v.value) o ON true
    WHERE r.kind='field' AND d.name LIKE '%: %' AND d.name NOT LIKE 'Roadmap: E%' AND d.name<>'Roadmap: Status' ORDER BY d.name`);
  assert.deepEqual(fields,[{name:'Campaign: Wave',number:2,value:'Wave 4'},{name:'Old plan: Sprint',number:null,value:null}]);
  const report=await response<ProjectSyncReportPage>(await f.request(f.admin,path+'/report?remoteProject='+project.id),200);
  assert.deepEqual(report.items.filter(row=>row.reason==='sprint-level').map(row=>[row.issueKey,row.values]),[['WAREHOUSE-1',['Iteration 2']]],
    'an epic is not planned in Taskcup, and a sub-issue shares the sprint of its parent');
  assert.deepEqual(report.items.filter(row=>row.reason==='unmapped'),[]);
});

const issueFieldValues=[['Arrival','2025-03-04'],['Docks','North, South'],['Effort','2.5'],['Estimate','3'],['Note','Seal checked'],['Risk','High']];

test('every kind of issue field value shown by a GitHub project reaches Taskcup',async t=>{
  const result=await transfer(t,withIssueFields);
  assert.deepEqual(await projectValues(result),issueFieldValues);
  assert.deepEqual(await reported(result,'unread-field','closed-field'),[]);
});

test('an issue field value of an unknown kind is named in the report and the value transferred before stays',async t=>{
  const result=await transfer(t,withIssueFields),{state}=result.remote;
  const original=state.items[2]![0]!.values,values=[...original];
  state.items[2]![0]!.values=values;
  values[1]=issueFieldValue('PVTF_effort','Duration',{seconds:5400});
  values[2]=issueFieldValue('PVTF_arrival','Date',{value:'soon'});
  await changeIssue(result);
  assert.deepEqual(await projectValues(result),issueFieldValues);
  assert.deepEqual(await reported(result,'unread-field'),[['unread-field','issue','2',['Roadmap: Effort','Roadmap: Arrival']]]);
  state.items[2]![0]!.values=original;
  await changeIssue(result);
  assert.deepEqual(await reported(result,'unread-field'),[],'a value read again leaves the report');
});

// https://docs.github.com/public/fpt/schema.docs.graphql: ProjectV2ItemIssueFieldValue.issueFieldValue is null when the issue has no value.
test('an issue field without a value is empty: nothing is reported and clearing it on GitHub reaches Taskcup',async t=>{
  const result=await transfer(t,context=>{
    withIssueFields(context);
    context.remote.state.items[2]![0]!.values[0]={field:{id:'PVTF_note'},issueFieldValue:null};
  }),{state}=result.remote;
  assert.deepEqual(await reported(result,'unread-field'),[]);
  state.items[2]![0]!.values[1]={field:{id:'PVTF_effort'},issueFieldValue:null};
  await changeIssue(result);
  assert.deepEqual(await projectValues(result),issueFieldValues.filter(([name])=>name!=='Note' && name!=='Effort'));
  assert.deepEqual(await reported(result,'unread-field'),[]);
});

// https://docs.github.com/en/graphql/guides/forming-calls-with-graphql#working-with-errors: an error names the part it left null.
test('an issue field value GitHub failed to read is not an empty one',async t=>{
  const result=await transfer(t,withIssueFields),{state}=result.remote;
  state.answer=(query,_variables,reply)=>{
    if (!query.includes('issueFieldValue{')) return;
    const answer=reply() as {data:{repository:Record<string,{projectItems?:{nodes:{fieldValues:{nodes:Record<string,unknown>[]}}[]}}>}};
    const path=Object.entries(answer.data.repository).find(([,issue])=>issue?.projectItems?.nodes.length)?.[0];
    if (!path) return answer;
    answer.data.repository[path]!.projectItems!.nodes[0]!.fieldValues.nodes[0]!.issueFieldValue=null;
    return {...answer,errors:[{type:'INTERNAL',message:'Something went wrong',path:['repository',path,'projectItems','nodes',0,'fieldValues','nodes',0,'issueFieldValue']}]};
  };
  await changeIssue(result);
  assert.deepEqual(await projectValues(result),issueFieldValues);
  assert.deepEqual(await reported(result,'unread-field'),[['unread-field','issue','2',['Roadmap: Note']]]);
});

test('a GitHub server without issue field values names those fields and transfers the rest of the project',async t=>{
  const result=await transfer(t,context=>{
    withIssueFields(context);
    const {schema}=context.remote.state;
    schema.ProjectV2ItemFieldValue=schema.ProjectV2ItemFieldValue!.filter(name=>name!=='ProjectV2ItemIssueFieldValue');
    delete schema.ProjectV2IssueFieldValues;
  });
  assert.deepEqual(await projectValues(result),[['Estimate','3']]);
  assert.deepEqual(await reported(result,'unread-field'),[['PVTF_arrival','Arrival'],['PVTF_effort','Effort'],['PVTF_note','Note'],
    ['PVTMSSF_docks','Docks'],['PVTSSF_risk','Risk']].map(([id,name])=>['unread-field','source','field:'+id,['Roadmap: '+name]]));
});

test('a GitHub server that knows no issue fields transfers project values',async t=>{
  const result=await transfer(t,({remote:{state}})=>{
    state.schema={ProjectV2ItemFieldValue:['Date','Iteration','Number','SingleSelect','Text'].map(kind=>'ProjectV2ItemField'+kind+'Value'),ProjectV2FieldCommon:['id','name','dataType']};
  });
  assert.deepEqual(await projectValues(result),[['Estimate','3'],['Status','In review']]);
  assert.deepEqual(await reported(result,'unread-field','closed-field'),[]);
});

test('GitHub without access is reported before a transfer and pair synchronization stays off',async t=>{
  const {f,remote,path,selection,sync,settings}=await setup(t);
  remote.state.reply={status:401,body:{message:'Bad credentials'}};
  const revoked=await f.request(f.admin,path+'/preview','POST',selection);
  assert.equal(revoked.status,409);
  assert.equal((await revoked.json()).error.code,'PROJECT_SOURCE_AUTHORIZATION');
  remote.state.reply=undefined;
  remote.state.hiddenRepository=true;
  const hidden=await f.request(f.admin,path+'/preview','POST',selection);
  assert.equal(hidden.status,409);
  assert.equal((await hidden.json()).error.code,'PROJECT_SOURCE_NOT_FOUND','a repository the token cannot see does not come back by waiting');
  const {rows:[account]}=await f.db.pool.query<{id:string}>(`INSERT INTO users(name,email,service_account) VALUES('GitHub writer',$1,true) RETURNING id`,
    [randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,account!.id]);
  const pair=await f.request(f.admin,sync,'PUT',{...settings,version:1,enabled:true,actorId:account!.id});
  assert.equal(pair.status,409);
  assert.equal((await pair.json()).error.code,'PEER_SYNC_PAIRS_UNSUPPORTED');
  const oauth=await f.request(f.admin,sync,'PUT',{...settings,version:1,credential:{kind:'jira-oauth',clientId:'warehouse-app',clientSecret:'fixture-secret'}});
  assert.equal(oauth.status,400);
});

test('sub-issues whose parents form a loop are transferred, linked to their parents and named in the report',async t=>{
  const result=await transfer(t,({remote:{state}})=>{
    state.drafts=state.drafts.map(draft=>draft.number===1?{...draft,parent:3}:draft.number===3?{...draft,children:1}:draft);
  }),{f,projectId}=result;
  const {rows}=await f.db.pool.query('SELECT number FROM issues WHERE project_id=$1 AND parent_id IS NULL ORDER BY number',[projectId]);
  assert.deepEqual(rows.map(row=>row.number as number),[1,2,3,5]);
  assert.deepEqual(await reported(result,'parent-loop'),['1','2','3'].map(id=>['parent-loop','issue',id,[]]));
  const links=async()=>(await f.db.pool.query('SELECT count(*)::int AS count FROM issue_links l JOIN issues i ON i.id=l.source_id WHERE i.project_id=$1',[projectId])).rows[0]!.count as number;
  assert.equal(await links(),3);
  result.remote.state.drafts=result.remote.state.drafts.map(draft=>draft.number===1?{...draft,parent:undefined,updated:new Date().toISOString()}:draft);
  await changeIssue(result);
  assert.deepEqual((await reported(result,'parent-loop')).map(([,,id])=>id).includes('1'),false,'a loop that is gone leaves the report');
});

const foreignParent=(state:{drafts:{number:number}[]})=>{
  state.drafts=state.drafts.map(draft=>draft.number===5?{...draft,parent:7,parentRepository:'acme/docks'}:draft);
};
test('an issue under a parent in another repository is transferred and the report says so',async t=>{
  const result=await transfer(t,({remote:{state}})=>foreignParent(state)),{f,projectId}=result;
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1 AND number=5',[projectId])).rowCount,1);
  assert.deepEqual(await reported(result,'external-parent','missing-parent'),[['external-parent','issue','5',[]]]);
});

test('a parent in another repository becomes a link to its page',async t=>{
  const result=await transfer(t,({remote:{state}})=>foreignParent(state)),{f}=result;
  const {rows}=await f.db.pool.query<{url:string}>("SELECT data->'object'->>'url' AS url FROM issue_remote_links");
  assert.deepEqual(rows.map(row=>new URL(row.url).pathname),['/acme/docks/issues/7']);
});
