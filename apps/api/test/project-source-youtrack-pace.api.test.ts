import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {attachment,comment,day,directYouTrack as directSource,project,sprint,youtrackIssue,restrictedTo} from './fixtures/project-source-youtrack';

const api='https://www.jetbrains.com/help/youtrack/devportal/';
const sourceProject={id:project.id,key:'WH',name:project.name};
const many=<T>(count:number,row:(n:number)=>T)=>Array.from({length:count},(_,index)=>row(index+1));
const context={projectKey:'WH'};

test('YouTrack resumes after the issues it has read when the server asks to wait in the middle of a page',async t=>{
  const tasks=many(50,n=>youtrackIssue(n,{tags:many(43,i=>'tag '+i)}));
  const {tracker,source}=await directSource(t,{issues:tasks,retryAfter:'1'});
  // The server answers 30 requests, then 429 to everything until the caller comes back.
  const budget=30;
  const found:string[]=[];
  let cursor={page:null as string|null,watermark:null as string|null},turns=0,waits=0;
  do {
    assert.ok(++turns<=20,'the page does not move past '+found.length+' issues');
    source.budget=budget;
    try {
      const page=await tracker.issues(sourceProject,cursor,context);
      found.push(...page.items.map(issue=>issue.key));
      cursor={page:page.next,watermark:page.watermark};
    } catch (error) {
      assert.ok(error instanceof SourceFailure && error.reason==='retry' && error.retryAfterMs===1000,String(error));
      waits++;
    }
  } while (cursor.page!==null || !found.length);
  assert.deepEqual(found,tasks.map(task=>task.idReadable),'every issue once, in order');
  assert.equal(waits,0);
});

test('YouTrack reads a page of ordinary issues with the same requests as before',async t=>{
  const {tracker,source}=await directSource(t,{issues:many(50,n=>youtrackIssue(n,{tags:['stock']}))});
  await tracker.issues(sourceProject,{page:null,watermark:null},context);
  assert.deepEqual(source.calls.map(call=>call.path),['/api/admin/projects/'+project.id,'/api/issues','/api/workItems']);
});

test(api+'api-entity-Tag.html: a tag its owner keeps closed does not become a label, and the report does not name it',async t=>{
  const task=youtrackIssue(1,{tags:['stock']});
  const shared={...task.tags[0]!};
  const closed=(name:string,readSharingSettings?:object)=>({...shared,id:'6-'+name.length,name,readSharingSettings}) as typeof shared;
  task.tags.push(
    closed('Owner only',{permittedGroups:[],permittedUsers:[]}),
    closed('For one colleague',{permittedGroups:[],permittedUsers:[{id:'1-4',$type:'User'}]}),
    closed('For the auditors',{permittedGroups:[{id:'3-2',allUsersGroup:false,$type:'UserGroup'}],permittedUsers:[]}),
    closed('Of another team',{permittedGroups:[{id:'3-9',allUsersGroup:false,teamForProject:{id:'0-8',$type:'Project'},$type:'UserGroup'}],permittedUsers:[]}),
    closed('Told nothing about'),
    closed('Own team',{permittedGroups:[{id:'3-7',allUsersGroup:false,teamForProject:{id:project.id,$type:'Project'},$type:'UserGroup'}],permittedUsers:[]}),
    closed('Own team in 2026.1',{permittedGroups:[{id:'3-7',allUsersGroup:false,project:{id:project.id,$type:'Project'},$type:'ProjectTeam'}],permittedUsers:[]}));
  const open=youtrackIssue(2,{tags:['stock']});
  const {tracker}=await directSource(t,{issues:[task,open]});
  const [first,second]=(await tracker.issues(sourceProject,{page:null,watermark:null},context)).items;
  assert.ok(first?.availability==='available' && second?.availability==='available');
  assert.deepEqual(first.labels,['stock','Own team','Own team in 2026.1']);
  assert.deepEqual([first.privateValues,second.privateValues],[['labels'],undefined]);
  assert.doesNotMatch(JSON.stringify(first),/Owner only|colleague|auditors|another team|nothing about/u);
});

test(api+'api-entity-ProjectTeam.html: a tag open to the whole team of the transferred project becomes a label, because the team is who sees its issues',async t=>{
  const group=(fields:object)=>({permittedGroups:[{id:'3-7',allUsersGroup:false,$type:'UserGroup',...fields}],permittedUsers:[]});
  const team=group({teamForProject:{id:project.id,$type:'Project'}});
  const sharing:Record<string,object|null|undefined>={'whole team':team,'part of the team':{permittedGroups:[],permittedUsers:[{id:'1-4',$type:'User'},{id:'1-5',$type:'User'}]},
    'another group':group({}),'another team':group({teamForProject:{id:'0-8',$type:'Project'}}),'unknown visibility':null,'untold visibility':undefined};
  const task=youtrackIssue(1,{tags:['stock']});
  const [base]=task.tags;
  task.tags=Object.entries(sharing).map(([name,readSharingSettings],index)=>({...base!,id:'6-'+index,name,readSharingSettings})) as typeof task.tags;
  const {tracker}=await directSource(t,{issues:[task]});
  const labels=async()=>{
    const [issue]=(await tracker.issues(sourceProject,{page:null,watermark:null},context)).items;
    return issue?.availability==='available'?issue.labels:assert.fail();
  };
  assert.deepEqual(await labels(),['whole team']);
  Object.assign(task.tags[0]!,{readSharingSettings:group({})});
  assert.deepEqual(await labels(),[],'a tag closed to the team later leaves the issue');
});

test(api+'resource-api-agiles.html: a board of many projects keeps its sprints',async t=>{
  const task=youtrackIssue(1),others=many(42,n=>({id:'0-'+(100+n),shortName:'X'+n,name:'Project '+n,$type:'Project'}));
  const board=(id:string,name:string,issues:string[])=>({id,name,projects:[...others,project],sprints:[{...sprint,id:'109-'+id,issues}]});
  const {tracker,source}=await directSource(t,{issues:[task],boards:[board('108-1','Shared work',[task.id])]});
  const environment=await tracker.environment!(sourceProject);
  assert.deepEqual(environment.sprints?.map(row=>row.id),['109-108-1']);
  assert.equal(environment.incomplete,undefined);
  const [issue]=(await tracker.issues(sourceProject,{page:null,watermark:null},{...context,environment})).items;
  assert.ok(issue?.availability==='available');
  assert.deepEqual(issue.environment?.sprints,['109-108-1']);

  const foreign=many(60,n=>({...youtrackIssue(n+10),project:{...project,id:'0-101'}}));
  source.issues.push(...foreign);
  source.boards=[{...board('108-2','Long sprints',foreign.map(row=>row.id)),projects:others},{...board('108-3','Short sprints',[foreign[0]!.id]),projects:others}];
  const unknown=await tracker.environment!(sourceProject);
  assert.deepEqual(unknown.sprints,[]);
  assert.deepEqual(unknown.incomplete,[{id:'108-2',name:'Long sprints',sprints:true},{id:'108-3',name:'Short sprints',sprints:true}],
    'a board whose list of projects may be cut is named unless its sprints plan an issue of the project');
});

test('YouTrack still reads comments and time when the list of files is closed, without showing a file',async t=>{
  const task=youtrackIssue(1),localId=randomUUID();
  const note=comment('4-11','See ![](photo.png)',day(3)),hidden=comment('4-12','Closed',day(3),restrictedTo);
  const {tracker,source}=await directSource(t,{issues:[task],comments:new Map([[task.id,[note,hidden]]]),
    attachments:new Map([[task.id,[attachment('74-1','photo.png',Buffer.from('photo'),day(2),{mimeType:'image/png'})]]])});
  const rendering={...context,attachmentReferences:async()=>new Map([[task.id,[{file:'74-1',reference:'photo.png',localId}]]])};
  const read=async()=>(await tracker.details(sourceProject,{id:task.id,key:'WH-1'},'comment',null,rendering)).items;
  assert.ok(JSON.stringify(await read()).includes(localId),'an open file is shown');
  source.closedFiles=true;
  const items=await read();
  assert.deepEqual(items.map(item=>[item.id,item.kind==='comment' && item.restricted]),[['4-11',false],['4-12',true]]);
  assert.doesNotMatch(JSON.stringify(items),new RegExp(localId));
  await assert.rejects(tracker.details(sourceProject,{id:task.id,key:'WH-1'},'attachment',null,rendering),
    error=>error instanceof SourceFailure && error.reason==='unavailable','the files themselves stay unavailable');
});
