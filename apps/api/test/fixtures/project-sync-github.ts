import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import type {ProjectSyncPreview,ProjectSyncReportPage,ProjectSyncStatus} from '@taskcup/shared';
import {githubEndpoint} from '../../src/modules/peer-sync/providers/github-http';
import {issueFixture,response} from '../issues-fixture';
import {githubFixture,planner,project,token,type BoardField,type BoardIteration} from './project-source-github';
import {until,withWebhookEnv} from './webhooks';

export async function setup(t:TestContext) {
  withWebhookEnv(t);
  const remote=await githubFixture(t);
  t.mock.method(githubEndpoint,'api',()=>remote.api);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',
    {provider:'github',name:'Warehouse on GitHub',baseUrl:'https://github.example'}),201);
  const sync=sites+'/'+site.id+'/sync';
  const settings={version:0,enabled:false,actorId:null,syncComments:true,syncAttachments:true,statuses:[]};
  await response(await f.request(f.admin,sync,'PUT',{...settings,credential:{kind:'token',token}}),200);
  const path=sites+'/'+site.id+'/project-sync',selection={remoteProject:project.id};
  const passRow=async()=>(await f.db.pool.query<{phase:string;state:string;lease:string|null;remaining:number;last_problem:string|null}>(
    `SELECT phase,state,lease,last_problem,extract(epoch FROM ready_at-clock_timestamp())::float8 AS remaining
     FROM peer_project_passes WHERE source_site_id=$1`,[site.id])).rows[0];
  const idle=()=>until(async()=>{
    const pass=await passRow();
    assert.notEqual(pass?.state,'failed','worker stopped with '+pass?.last_problem);
    return pass?.phase==='changes' && pass.state==='running' && !pass.lease && pass.remaining>10?pass:undefined;
  },'GitHub transfer did not finish its catch-up',30_000);
  const wake=()=>f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[site.id]);
  return {f,remote,site,sync,settings,path,selection,idle,wake};
}

export type Context=Awaited<ReturnType<typeof setup>>;
export async function transfer(t:TestContext,prepare?:(context:Context)=>Record<string,string>|void,fields?:Record<string,string>) {
  const context=await setup(t);
  const {f,path,selection}=context;
  const people=prepare?.(context);
  const projects=await response<{items:{id:string;key:string;name:string}[]}>(await f.request(f.admin,path+'/projects'),200);
  assert.deepEqual(projects.items,[project]);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,path+'/preview','POST',selection),200);
  assert.deepEqual([preview.counts.issues,preview.counts.comments,preview.counts.attachments,preview.counts.worklogs],[4,2,0,0]);
  assert.equal(preview.createClassifications,true);
  assert.ok(['5101','5102'].every(id=>preview.options.people.some(person=>person.id===id)));
  const mapping={types:{},statuses:{},priorities:{},people:{[String(planner.id)]:f.member.id,...people},...fields&&{fields}};
  const started=await response<ProjectSyncStatus>(await f.request(f.admin,path+'/start','POST',{...selection,confirmUnrestricted:true,mapping}),200);
  await context.idle();
  return {...context,preview,projectId:started.pass!.projectId};
}

export type Transfer=Awaited<ReturnType<typeof transfer>>;

// https://docs.github.com/public/fpt/schema.docs.graphql: a project shows an issue field with the value the issue has.
export const issueField=(id:string,name:string,dataType:string,options?:{id:string;name:string}[],visibility='ALL')=>
  ({id,name,dataType,isIssueField:true,issueField:{visibility},...options&&{options}});
export const issueFieldValue=(id:string,type:string,value:Record<string,unknown>)=>({field:{id},issueFieldValue:{__typename:'IssueField'+type+'Value',id:'IFV_'+id,...value}});

export function withIssueFields({remote:{state}}:Context) {
  state.boards[0]!.fields.push(issueField('PVTF_note','Note','TEXT'),issueField('PVTF_effort','Effort','NUMBER'),issueField('PVTF_arrival','Arrival','DATE'),
    issueField('PVTSSF_risk','Risk','SINGLE_SELECT',[{id:'1f0c2b3a',name:'Low'},{id:'2e1d3c4b',name:'High'}]),issueField('PVTMSSF_docks','Docks','MULTI_SELECT'));
  const option=(id:string,name:string)=>({id,name,color:'BLUE',priority:1});
  state.items={2:[{id:'PVTI_2',values:[
    issueFieldValue('PVTF_note','Text',{value:'Seal checked'}),issueFieldValue('PVTF_effort','Number',{value:2.5}),
    issueFieldValue('PVTF_arrival','Date',{value:'2025-03-04'}),
    issueFieldValue('PVTSSF_risk','SingleSelect',{optionId:'IFSSO_kwDOA1',name:'High',value:'High',color:'RED'}),
    issueFieldValue('PVTMSSF_docks','MultiSelect',{options:[option('IFSSO_kwDOB1','North'),option('IFSSO_kwDOB2','South')],value:'North, South'}),
    {number:3,field:{id:'PVTF_estimate'}},
  ]}]};
}

export async function projectValues({f,projectId}:Transfer) {
  const {rows}=await f.db.pool.query<{name:string;value:string}>(`SELECT d.name,coalesce((SELECT string_agg(option->>'name',', ' ORDER BY option->>'name')
      FROM jsonb_array_elements(to_jsonb(d.options)) option WHERE v.value @> (option->'id')),v.value#>>'{}') AS value
    FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id JOIN issues i ON i.id=v.issue_id
    WHERE i.project_id=$1 AND i.number=2 AND d.name LIKE 'Roadmap: %' AND customfield_visible(d,i.project_id,i.type_id) ORDER BY d.name`,[projectId]);
  return rows.map(row=>[row.name.slice('Roadmap: '.length),row.value]);
}

export async function reported({f,path}:Context,...reasons:string[]) {
  const report=await response<ProjectSyncReportPage>(await f.request(f.admin,path+'/report?remoteProject='+project.id),200);
  return report.items.filter(row=>reasons.includes(row.reason)).map(row=>[row.reason,row.kind,row.sourceId,row.values??[]]);
}

const seconds=(ms:number)=>new Date(ms).toISOString().replace(/\.\d{3}Z$/u,'Z');
// Wakes the transfer and waits for it to finish with whatever GitHub shows by now.
export async function next({wake,idle}:Context) {
  await wake();
  await idle();
}
// The time between two readings of the fields, without waiting for it.
export const later=({f}:Context,hours=1)=>f.db.pool.query("UPDATE peer_project_environment_refs SET missing_since=missing_since-$1*interval '1 hour'",[hours]);
export async function changeIssue(context:Context,number=2) {
  const draft=context.remote.state.drafts.find(row=>row.number===number)!;
  draft.updated=seconds(Math.max(Date.now(),Date.parse(draft.updated)+1000));
  await next(context);
}

export const iterationField=(id:string,iterations:BoardIteration[],completedIterations:BoardIteration[]=[]):BoardField=>
  ({id,name:'Sprint',dataType:'ITERATION',configuration:{duration:14,startDay:1,iterations,completedIterations}});
export const iterationValue=(id:string,row:BoardIteration)=>({iterationId:row.id,title:row.title,field:{id}});

export async function sprintRows({f,projectId}:Transfer) {
  const {rows}=await f.db.pool.query<{name:string;members:number[]}>(`SELECT s.name,array(SELECT i.number FROM board_imported_sprint_members m
    JOIN issues i ON i.id=m.issue_id WHERE m.sprint_id=s.id ORDER BY i.number) AS members FROM board_sprints s
    JOIN peer_project_environment_refs r ON r.local_id=s.id AND r.kind='sprint' WHERE s.project_id=$1 AND s.deleted_at IS NULL ORDER BY s.start_date`,[projectId]);
  return rows;
}
