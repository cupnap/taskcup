import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {attachment,comment,customFields,day,fields,people,project,projectField,projectFields,sprint,states,types,workItem,directYouTrack as directSource,youtrackIssue,
  type YouTrackSource} from './fixtures/project-source-youtrack';

const pagination='https://www.jetbrains.com/help/youtrack/devportal/api-concept-pagination.html: ';
const sourceProject={id:project.id,key:'WH',name:project.name};
const first={page:null,watermark:null};
const many=<T>(count:number,row:(n:number)=>T)=>Array.from({length:count},(_,index)=>row(index+1));
const bytes=Buffer.from('фото');

type Issue=Awaited<ReturnType<NonNullable<Awaited<ReturnType<typeof directSource>>['tracker']['readIssue']>>>;
const shown=(issue:Issue|undefined)=>issue?.availability==='available'?issue:assert.fail('expected an available issue');
const ids=(rows:readonly {id:string}[]|undefined)=>(rows??[]).map(row=>row.id);

const release=(n:number)=>({id:'133-'+n,name:'2025.'+n,released:false,archived:false,releaseDate:null,startDate:null,description:null,ordinal:n,$type:'VersionBundleElement'});
const textField=(n:number)=>({id:'59-'+n,name:'Ячейка '+n,fieldType:{id:'string',$type:'FieldType'},$type:'CustomField'});

test(pagination+'an issue keeps every tag, file, link and field past the default limit of a nested list',async t=>{
  const linked=many(45,n=>youtrackIssue(n+1));
  const task=youtrackIssue(1,{tags:many(60,n=>'метка '+n),requiredFor:linked,fields:{state:states.progress,type:types.bug,assignee:people.oleg}});
  const files=many(55,n=>attachment('74-'+n,'фото-'+n+'.jpg',bytes,day(2),{mimeType:'image/jpeg'}));
  task.attachments=files;
  const cells=many(48,n=>({id:'93-'+n,name:textField(n).name,value:'A-'+n,$type:'SimpleIssueCustomField',
    projectCustomField:{id:'93-'+n,field:textField(n),$type:'SimpleProjectCustomField'}}));
  task.customFields=[...cells,...customFields({state:states.progress,type:types.bug,assignee:people.oleg})] as never;
  const {tracker}=await directSource(t,{issues:[task,...linked],attachments:new Map([[task.id,files]]),
    projectFields:[...projectFields,...many(48,n=>projectField('93-'+n,'SimpleProjectCustomField',textField(n)))]});
  const context={projectKey:'WH',environment:await tracker.environment!(sourceProject)};
  for (const read of [(await tracker.issues(sourceProject,first,context)).items.find(issue=>issue.id===task.id),
    await tracker.readIssue!(sourceProject,{id:task.id,key:'WH-1'},context)]) {
    const issue=shown(read);
    assert.equal(issue.labels.length+issue.lostLabels!.length,60,'the labels above the limit of an issue are named');
    assert.equal(issue.attachments,55);
    assert.equal(issue.links.length,45);
    assert.deepEqual([issue.type.name,issue.status.name,issue.assignee?.id],['Bug','In Progress',people.oleg.id]);
    assert.equal(Object.keys(issue.environment!.fields??{}).filter(id=>id.startsWith('59-')).length,48);
  }
});

test(pagination+'a description embeds a file past the default limit',async t=>{
  const files=many(50,n=>attachment('74-'+n,'фото-'+n+'.jpg',bytes,day(2),{mimeType:'image/jpeg'}));
  const task=youtrackIssue(1,{description:'![](фото-50.jpg)',attachments:files});
  const note=comment('4-11','![](фото-50.jpg)',day(3));
  const {tracker}=await directSource(t,{issues:[task],attachments:new Map([[task.id,files]]),comments:new Map([[task.id,[note]]])});
  const localId=randomUUID();
  const context={projectKey:'WH',attachmentReferences:(issues:string[])=>Promise.resolve(new Map(issues.map(id=>[id,[{file:'74-50',reference:'фото-50.jpg',localId}]])))};
  const identity={id:task.id,key:'WH-1'};
  assert.ok(JSON.stringify(shown(await tracker.readIssue!(sourceProject,identity,context)).description.document).includes(localId),'the description');
  const [item]=(await tracker.details(sourceProject,identity,'comment',null,context)).items;
  assert.ok(item?.kind==='comment' && JSON.stringify(item.body.document).includes(localId),'a comment');
});

test(pagination+'comments, work items and files read every page',async t=>{
  const task=youtrackIssue(1);
  const identity={id:task.id,key:'WH-1'};
  const {tracker}=await directSource(t,{issues:[task],comments:new Map([[task.id,many(60,n=>comment('4-'+n,'Заметка '+n,day(3)))]]),
    workItems:new Map([[task.id,many(60,n=>workItem('140-'+n,15,day(4),'Смена '+n))]]),
    attachments:new Map([[task.id,many(60,n=>attachment('74-'+n,'фото-'+n+'.jpg',bytes,day(2)))]])});
  for (const kind of ['comment','worklog','attachment'] as const) {
    const found=new Set<string>();
    for (let cursor:string|null=null;;) {
      const page=await tracker.details(sourceProject,identity,kind,cursor,{projectKey:'WH'});
      for (const item of page.items) found.add(item.id);
      cursor=page.next;
      if (cursor===null) break;
    }
    assert.equal(found.size,60,kind);
  }
});

test(pagination+'the project keeps every status, type, version and component of a long list',async t=>{
  const state=(n:number)=>({id:'69-'+n,name:'Состояние '+n,isResolved:n===60,ordinal:n,$type:'StateBundleElement'});
  const type=(n:number)=>({id:'67-'+n,name:'Вид '+n,ordinal:n,$type:'EnumBundleElement'});
  const part=(n:number)=>({id:'95-'+n,name:'Стеллаж '+n,archived:false,description:null,ordinal:n,$type:'OwnedBundleElement'});
  const {tracker}=await directSource(t,{projectFields:[projectField('92-3','StateProjectCustomField',fields.state,many(60,state),'StateBundle'),
    projectField('92-2','EnumProjectCustomField',fields.type,many(60,type),'EnumBundle'),
    projectField('92-4','VersionProjectCustomField',fields.fix,many(60,release),'VersionBundle'),
    projectField('92-0','OwnedProjectCustomField',fields.subsystem,many(60,part),'OwnedBundle')]});
  const environment=await tracker.environment!(sourceProject);
  assert.deepEqual(ids(environment.statuses),many(60,n=>'69-'+n));
  assert.equal(environment.statuses!.at(-1)!.category,'done');
  assert.ok(many(60,n=>'67-'+n).every(id=>ids(environment.types).includes(id)));
  assert.deepEqual(ids(environment.versions),many(60,n=>'133-'+n));
  assert.deepEqual(ids(environment.components),many(60,n=>'95-'+n));
});

test(pagination+'issues keep their sprints on a board with long sprints and many of them',async t=>{
  const issues=many(60,n=>youtrackIssue(n));
  const board=(id:string,sprints:object[],projects:object[]=[project])=>({id,name:'Доска '+id,projects,sprints}) as NonNullable<YouTrackSource['boards']>[number];
  const other=board('108-99',[{...sprint,id:'109-999',issues:ids(issues)}],[{id:'0-8',shortName:'HR',name:'HR'}]);
  const {tracker}=await directSource(t,{issues,boards:[board('108-0',many(55,n=>({...sprint,id:'109-'+n,name:'Спринт '+n,issues:n===55?ids(issues):[]}))),
    ...many(50,n=>board('108-'+n,[])),board('108-51',[{...sprint,id:'109-60',name:'Приёмка',issues:[issues[59]!.id]}]),other]});
  const environment=await tracker.environment!(sourceProject);
  assert.equal(environment.sprints?.length,56);
  const context={projectKey:'WH',environment},found=new Map<string,string[]|undefined>();
  for (let page:string|null=null;;) {
    const result=await tracker.issues(sourceProject,{page,watermark:null},context);
    for (const issue of result.items) found.set(issue.key,shown(issue).environment!.sprints);
    page=result.next;
    if (page===null) break;
  }
  assert.deepEqual([...found].filter(([,sprints])=>!sprints?.includes('109-55')),[],'every issue of the long sprint');
  assert.deepEqual(found.get('WH-60')?.sort(),['109-55','109-60']);
});

test(pagination+'a field with more values than one answer holds is reported, because the API has no further page for them',async t=>{
  const releases=many(60,release);
  const task=youtrackIssue(1,{fields:{state:states.open,type:types.task,fix:releases}}),short=youtrackIssue(2,{fields:{state:states.open,type:types.task,fix:releases.slice(0,3)}});
  const {tracker}=await directSource(t,{issues:[task,short]});
  const items=(await tracker.issues(sourceProject,first,{projectKey:'WH'})).items.map(shown);
  assert.deepEqual(items.map(issue=>issue.incompleteFields),[['58-5'],undefined]);
});
