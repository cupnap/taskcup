import assert from 'node:assert/strict';
import {test} from 'node:test';
import {project} from './fixtures/project-source-github';
import {issueField,issueFieldValue,iterationField,iterationValue,next,projectValues,reported,sprintRows,transfer,withIssueFields,type Context} from './fixtures/project-sync-github';
import {response} from './issues-fixture';

// https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/managing-issue-fields#setting-field-visibility:
// a new field is restricted to people who can triage, and only a public one is shown to everyone who sees the issue.
const closed=(id:string,name:string)=>['closed-field','source','field:'+id,['Roadmap: '+name]];
const show=({remote:{state}}:Context,id:string,visibility:string|null)=>{
  state.boards[0]!.fields.find(field=>field.id===id)!.issueField=visibility===null?null:{visibility};
};

test('an issue field is transferred only when GitHub says everyone who sees the issue sees the field',async t=>{
  const result=await transfer(t,context=>{
    withIssueFields(context);
    show(context,'PVTF_note','RESTRICTED');
    show(context,'PVTF_arrival','ORG_ONLY');
    show(context,'PVTSSF_risk','TEAM_ONLY');
    show(context,'PVTMSSF_docks',null);
  });
  const {f,projectId,path}=result;
  assert.deepEqual(await projectValues(result),[['Effort','2.5'],['Estimate','3']]);
  assert.deepEqual(await reported(result,'closed-field'),[closed('PVTF_arrival','Arrival'),closed('PVTF_note','Note'),closed('PVTMSSF_docks','Docks'),closed('PVTSSF_risk','Risk')]);
  const csv=await (await f.request(f.admin,path+'/report.csv?remoteProject='+project.id)).text();
  assert.doesNotMatch(csv,/Seal checked|2025-03-04|High|North/u,'the report names the field and never its value');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member') ON CONFLICT DO NOTHING",[projectId,f.viewer.id]);
  assert.doesNotMatch(JSON.stringify(await response(await f.request(f.viewer,'/issues/'+project.key+'-2'),200)),/Seal checked|2025-03-04|North/u);
});

test('only whoever manages the transfer reads the names of closed fields',async t=>{
  const {f,path,projectId}=await transfer(t,context=>{withIssueFields(context);show(context,'PVTF_note','RESTRICTED');});
  for (const id of [projectId,f.main.id]) await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member') ON CONFLICT DO NOTHING",[id,f.viewer.id]);
  for (const report of ['/report','/report.csv']) {
    const refused=await f.request(f.viewer,path+report+'?remoteProject='+project.id);
    assert.ok([403,404].includes(refused.status),report+' answered '+refused.status);
    assert.doesNotMatch(await refused.text(),/Roadmap/u);
  }
});

test('a server that cannot tell who sees an issue field keeps it closed',async t=>{
  const result=await transfer(t,context=>{
    withIssueFields(context);
    const {schema}=context.remote.state;
    delete schema.IssueFieldCommon;
    for (const type of Object.keys(schema)) schema[type]=schema[type]!.filter(name=>name!=='issueField');
  });
  assert.deepEqual(await projectValues(result),[['Estimate','3']]);
  assert.equal((await reported(result,'closed-field')).length,5);
});

test('closing an issue field on GitHub withdraws its values from issues that did not change, and opening it returns them',async t=>{
  const result=await transfer(t,withIssueFields);
  // The last window already covers every issue: from here on GitHub lists none of them as changed.
  result.remote.state.drafts=result.remote.state.drafts.map(draft=>({...draft,updated:'2025-01-17T11:30:00Z'}));
  assert.ok((await projectValues(result)).some(([name])=>name==='Note'));
  show(result,'PVTF_note','RESTRICTED');
  await next(result);
  assert.deepEqual((await projectValues(result)).map(([name])=>name),['Arrival','Docks','Effort','Estimate','Risk']);
  assert.deepEqual(await reported(result,'closed-field','unlisted-field'),[['unlisted-field','source','field:PVTF_note',[]]]);
  show(result,'PVTF_note','ALL');
  await next(result);
  assert.deepEqual((await projectValues(result)).find(([name])=>name==='Note'),['Note','Seal checked']);
  assert.deepEqual(await reported(result,'closed-field','unlisted-field'),[]);
});

const week={id:'a1b2c3d4',title:'Iteration 1',startDate:'2024-12-01',duration:14};
for (const visibility of ['PUBLIC','INTERNAL'] as const) test('a private project of a '+visibility.toLowerCase()+' repository stays closed',async t=>{
  const result=await transfer(t,({remote:{state}})=>{
    state.visibility=visibility;
    state.boards[0]!.fields.push(iterationField('PVTIF_sprint',[],[week]));
    state.items[2]![0]!.values.push(iterationValue('PVTIF_sprint',week));
  });
  assert.deepEqual(await projectValues(result),[]);
  assert.deepEqual(await sprintRows(result),[],'a sprint would name the iterations of the closed project');
  assert.deepEqual(await reported(result,'closed-field'),[closed('PVTF_estimate','Estimate'),closed('PVTIF_sprint','Sprint'),closed('PVTSSF_status','Status')]);
});

test('making a project of a public repository private withdraws its values and its sprints',async t=>{
  const result=await transfer(t,({remote:{state}})=>{
    state.visibility='PUBLIC';
    state.boards[0]!.public=true;
    state.boards[0]!.fields.push(issueField('PVTF_note','Note','TEXT'),iterationField('PVTIF_sprint',[],[week]));
    state.items[2]![0]!.values.push(issueFieldValue('PVTF_note','Text',{value:'Seal checked'}),iterationValue('PVTIF_sprint',week));
  });
  assert.deepEqual(await projectValues(result),[['Estimate','3'],['Note','Seal checked'],['Status','In review']]);
  assert.deepEqual(await sprintRows(result),[{name:'Iteration 1',members:[2]}]);
  result.remote.state.boards[0]!.public=false;
  await next(result);
  assert.deepEqual(await projectValues(result),[]);
  assert.deepEqual(await sprintRows(result),[]);
});
