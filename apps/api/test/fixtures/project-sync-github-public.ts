import type {TestContext} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {response} from '../issues-fixture';
import {project} from './project-source-github';
import {issueFieldValue,iterationField,iterationValue,transfer,withIssueFields,type Context} from './project-sync-github';

const day=(offset:number)=>new Date(Date.now()+offset*86_400_000).toISOString().slice(0,10);
const week={id:'a1b2c3d4',title:'Rollout window',startDate:day(-3),duration:14};
const past={id:'b2c3d4e5',title:'Audit window',startDate:'2024-12-01',duration:14};
const issuePath=(number:number)=>'/issues/'+project.key+'-'+number;

function publicRoadmap(context:Context) {
  withIssueFields(context);
  const {state}=context.remote,board=state.boards[0]!;
  state.visibility='PUBLIC';
  board.public=true;
  board.fields.push(iterationField('PVTIF_sprint',[week],[past]));
  state.items[2]![0]!.values.push(iterationValue('PVTIF_sprint',week));
  state.items[1]=[{id:'PVTI_1',values:[issueFieldValue('PVTF_note','Text',{value:'Remote receipt'}),iterationValue('PVTIF_sprint',past)]}];
}

// What a member without a right to manage the transfer gets wherever Taskcup shows fields and sprints.
export async function publicTransfer(t:TestContext) {
  const result=await transfer(t,publicRoadmap),{f,projectId,remote:{state}}=result;
  // The last window already covers every issue: from here on GitHub lists none of them as changed.
  state.drafts=state.drafts.map(draft=>({...draft,updated:'2025-01-17T11:30:00Z'}));
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member') ON CONFLICT DO NOTHING",[projectId,f.viewer.id]);
  const row=async<T extends object>(sql:string,...values:unknown[])=>(await f.db.pool.query<T>(sql,values)).rows[0]!;
  const note=await row<{id:string}>("SELECT id FROM customfield_definitions WHERE owner_project_id=$1 AND name='Roadmap: Note'",projectId);
  const board=await row<{id:string}>("SELECT id FROM boards WHERE project_id=$1 AND kind='scrum'",projectId);
  const read=async(path:string)=>JSON.stringify(await response(await f.request(f.viewer,path),200));
  const search=(query:string)=>'/query/search?'+new URLSearchParams({q:'project = '+project.key+' AND '+query});
  const pages={
    issues:async()=>await read(issuePath(1))+await read(issuePath(2)),
    history:()=>read(issuePath(1)+'/history'),
    export:()=>read('/query/export?'+new URLSearchParams({q:'project = '+project.key,format:'json',fields:'all'})),
    catalogue:()=>read('/projects/'+projectId+'/custom-fields'),
    suggestions:()=>read('/query/suggestions?'+new URLSearchParams({prefix:'Roadmap'})),
    sprints:async()=>await read('/boards/'+board.id+'/sprints?status=completed')+await read('/boards/'+board.id+'/sprints?status=active'),
  };
  const exposed=async(pattern:RegExp)=>{
    const found:string[]=[];
    for (const [page,text] of Object.entries(pages)) if (pattern.test(await text())) found.push(page);
    return found;
  };
  const value=async(number:number)=>{
    const {extensions}=await response<Issue>(await f.request(f.viewer,issuePath(number)),200);
    return (extensions?.customFields as Record<string,unknown>|undefined)?.[note.id];
  };
  const edit=(number:number,text:string)=>f.request(f.admin,issuePath(number),'PATCH',{extensions:{customFields:{[note.id]:text}}}).then(reply=>response<Issue>(reply,200));
  const found=async()=>(await response<{items:{key:string}[]}>(await f.request(f.viewer,search('cf['+note.id+'] IS NOT EMPTY')),200)).items.map(item=>item.key).sort();
  return {result,state,note,board,row,exposed,value,edit,found};
}
