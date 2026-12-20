import type {IncomingMessage} from 'node:http';
import type {TestContext} from 'node:test';
import {localSourceServer} from './project-source-jira';

// Shapes follow https://learn.microsoft.com/en-us/rest/api/azure/devops/?view=azure-devops-rest-6.0 samples.
// Empty fields are absent from work item responses; nothing here is sent as null.
export const organization='fabrikam';
export const azureProject={id:'6ce954b1-ce1f-45d1-b94d-e6bf2464ba2c',name:'Fabrikam Fiber',description:'Shop floor work',
  url:'https://dev.azure.com/fabrikam/_apis/projects/6ce954b1-ce1f-45d1-b94d-e6bf2464ba2c',state:'wellFormed',revision:411,
  visibility:'private',lastUpdateTime:'2025-01-10T08:00:00Z'};
export const otherProject={id:'eb6e4656-77fc-42a1-9181-4c6d8e9da5d1',name:'Склад',url:'https://dev.azure.com/fabrikam/_apis/projects/eb6e4656-77fc-42a1-9181-4c6d8e9da5d1',
  state:'wellFormed'};
export const token='azure-pat-read';

function identity(id:string,displayName:string,uniqueName:string) {
  return {displayName,url:'https://vssps.dev.azure.com/fabrikam/_apis/Identities/'+id,
    _links:{avatar:{href:'https://dev.azure.com/fabrikam/_apis/GraphProfile/MemberAvatars/aad.'+id}},id,uniqueName,
    imageUrl:'https://dev.azure.com/fabrikam/_api/_common/identityImage?id='+id,descriptor:'aad.'+id};
}
export const jamal=identity('d291b0c4-a05c-4ea6-8df1-4b41d5f39eff','Jamal Hartnett','fabrikamfiber4@example.test');
export const polina=identity('8c8c7d32-6b1b-47f4-b2e9-30b477b5ab3d','Полина Иванова','polina@fabrikam.example');
export const attachmentId='0f1c27a8-5d2c-4b0a-9b8e-6c1d2e3f4a5b';
export const fileBytes=Buffer.from('cargo');
export const created='2025-01-17T11:24:31.12Z';
export const areaId=126391,iterationId=126392;

type Fields=Record<string,unknown>;
type Relation={rel:string;url:string;attributes:Record<string,unknown>};
export type FixtureWorkItem={id:number;rev:number;project:string;fields:Fields;relations:Relation[];multilineFieldsFormat?:Record<string,unknown>};

// A work item of the Basic process; a parent link may point to a work item of any project in the organization.
export function workItemRow(base:string,id:number,type:string,title:string,{parent,project=azureProject}:{parent?:number;project?:{id:string;name:string}}={}):FixtureWorkItem {
  const fields={...azureFixtureState(base).items[0]!.fields,'System.Id':id,'System.WorkItemType':type,'System.Title':title,'System.State':'To Do',
    'System.TeamProject':project.name,'System.AreaPath':project.name,'System.IterationPath':project.name};
  return {id,rev:1,project:project.id,fields,relations:parent===undefined?[]:
    [{rel:'System.LinkTypes.Hierarchy-Reverse',url:base+'/_apis/wit/workItems/'+parent,attributes:{isLocked:false}}]};
}

// A link to anything but a work item, as in the samples of wit/work-items/update.
export const resourceLink=(rel:'ArtifactLink'|'Hyperlink',url:string,id:number,extra:Record<string,unknown>={}):Relation=>({rel,url,
  attributes:{authorizedDate:created,id,resourceCreatedDate:created,resourceModifiedDate:created,revisedDate:'9999-01-01T00:00:00Z',...extra}});

export function azureFixtureState(base:string) {
  const link=(rel:string,id:number,extra:Record<string,unknown>={})=>({rel,url:base+'/_apis/wit/workItems/'+id,attributes:{isLocked:false,...extra}});
  const common=(id:number,type:string,state:string,title:string):Fields=>({'System.Id':id,'System.AreaPath':azureProject.name,
    'System.TeamProject':azureProject.name,'System.IterationPath':azureProject.name,'System.WorkItemType':type,'System.State':state,
    'System.Reason':'New','System.CreatedDate':created,'System.CreatedBy':jamal,'System.ChangedDate':created,'System.ChangedBy':jamal,
    'System.CommentCount':0,'System.Title':title,'System.AreaId':126390,'System.IterationId':126389,
    'Microsoft.VSTS.Common.StateChangeDate':created});
  const image='<img src="'+base+'/'+azureProject.id+'/_apis/wit/attachments/'+attachmentId+'?fileName=waybill.txt" alt="waybill.txt">';
  const items:FixtureWorkItem[]=[
    {id:101,rev:2,project:azureProject.id,fields:{...common(101,'Epic','Doing','Склад'),'Microsoft.VSTS.Common.Priority':1},
      relations:[link('System.LinkTypes.Hierarchy-Forward',102)]},
    {id:102,rev:7,project:azureProject.id,fields:{...common(102,'Issue','To Do','Пересчитать запас'),'System.AssignedTo':polina,
      'System.Description':'<div><b>Сверить</b> накладные, <a href="#" data-vss-mention="version:2.0,'+jamal.id+'">@Jamal Hartnett</a></div>'+
        '<ul><li>паллеты</li><li><i>коробки</i></li></ul><div>'+image+'</div>',
      'System.Tags':'stock; inventory count','System.CommentCount':2,'Microsoft.VSTS.Common.Priority':2,'System.AreaId':areaId,
      'System.AreaPath':azureProject.name+'\\Web','System.IterationId':iterationId,'System.IterationPath':azureProject.name+'\\Sprint 1',
      'Custom.Customer':'Contoso','Microsoft.VSTS.Scheduling.DueDate':'2025-02-03T00:00:00Z'},
    relations:[link('System.LinkTypes.Hierarchy-Reverse',101,{comment:'decomposition of work'}),link('System.LinkTypes.Hierarchy-Forward',103),
      link('System.LinkTypes.Related',103),
      {rel:'AttachedFile',url:base+'/_apis/wit/attachments/'+attachmentId,attributes:{authorizedDate:created,id:2581,
        resourceCreatedDate:created,resourceModifiedDate:created,revisedDate:'9999-01-01T00:00:00Z',resourceSize:fileBytes.length,name:'waybill.txt'}}]},
    {id:103,rev:3,project:azureProject.id,fields:{...common(103,'Task','Done','Посчитать паллеты'),'Microsoft.VSTS.Common.Priority':3},
      relations:[link('System.LinkTypes.Hierarchy-Reverse',102),link('System.LinkTypes.Related',102)]},
    {id:104,rev:1,project:otherProject.id,fields:{...common(104,'Issue','To Do','Чужой проект'),'System.TeamProject':otherProject.name},relations:[]},
  ];
  const comment=(commentId:number,text:string,date:string)=>({workItemId:102,commentId,version:1,text,createdBy:jamal,createdDate:date,
    modifiedBy:jamal,modifiedDate:date,isDeleted:false,
    url:base+'/'+azureProject.id+'/_apis/wit/workItems/102/comments/'+commentId});
  const comments=[comment(44,'<p>Перенёс в правильную область</p>',created),
    comment(45,'<p>Полина возьмёт задачу, '+image+'</p>','2025-01-18T09:00:00Z')];
  return {items,comments,files:new Map([[attachmentId,fileBytes]]),streamed:false,status:200,retryAfter:'17',now:new Date('2025-01-20T10:00:00Z'),wiql:[] as string[],
    authorization:[] as (string|undefined)[],downloads:0,writeStatus:200,closedFields:new Set<string>(),
    beforeItem:undefined as ((id:number)=>void)|undefined,
    // Requests answered before every further one gets 429, and the size of a page of comments.
    budget:undefined as number|undefined,commentsPerPage:undefined as number|undefined,
    refuse:undefined as ((path:string)=>boolean)|undefined,
    patches:[] as {path:string;query:string;contentType:string|undefined;operations:{op:string;path:string;value?:unknown}[]}[]};
}
type State=ReturnType<typeof azureFixtureState>;

const fieldCatalogue=[
  {name:'Title',referenceName:'System.Title',type:'string',readOnly:false,url:''},
  {name:'Assigned To',referenceName:'System.AssignedTo',type:'string',readOnly:false,isIdentity:true,url:''},
  {name:'Priority',referenceName:'Microsoft.VSTS.Common.Priority',type:'integer',readOnly:false,url:''},
  {name:'Effort',referenceName:'Microsoft.VSTS.Scheduling.Effort',type:'double',readOnly:false,url:''},
  {name:'Customer',referenceName:'Custom.Customer',type:'string',readOnly:false,url:''},
  {name:'Unused',referenceName:'Custom.Unused',type:'string',readOnly:false,url:''},
].map(field=>({...field,url:'https://dev.azure.com/fabrikam/_apis/wit/fields/'+field.referenceName}));
const typeFields=(names:string[])=>names.map(referenceName=>({helpText:'',alwaysRequired:false,referenceName,
  name:fieldCatalogue.find(f=>f.referenceName===referenceName)?.name??referenceName,url:'https://dev.azure.com/fabrikam/_apis/wit/fields/'+referenceName}));
// The Basic process: Epics plan with Target Date, Issues carry a Due Date and Tasks have neither.
export const types=([['Epic','Microsoft.VSTS.WorkItemTypes.Epic',['System.Description','Microsoft.VSTS.Scheduling.TargetDate']],
  ['Issue','Microsoft.VSTS.WorkItemTypes.Issue',['System.Description','Microsoft.VSTS.Scheduling.DueDate']],
  ['Task','Microsoft.VSTS.WorkItemTypes.Task',['System.Description']]] as const)
  .map(([name,referenceName,own])=>({name,referenceName,description:'',color:'773B93',icon:{id:'icon_crown',url:''},isDisabled:false,
    fields:typeFields(['System.Title','System.AssignedTo','Microsoft.VSTS.Common.Priority','Microsoft.VSTS.Scheduling.Effort','Custom.Customer',...own]),
    transitions:{},url:'https://dev.azure.com/fabrikam/'+azureProject.id+'/_apis/wit/workItemTypes/'+encodeURIComponent(name!)}));
const states=[{name:'To Do',color:'b2b2b2',category:'Proposed'},{name:'Doing',color:'007acc',category:'InProgress'},
  {name:'Done',color:'339933',category:'Completed'}];
const typeReference=(name:string)=>({name,url:'https://dev.azure.com/fabrikam/'+azureProject.id+'/_apis/wit/workItemTypes/'+name});
const processConfiguration={
  typeFields:{Effort:{referenceName:'Microsoft.VSTS.Scheduling.Effort',name:'Effort',url:''}},
  taskBacklog:{name:'Tasks',referenceName:'Microsoft.TaskCategory',workItemTypes:[typeReference('Task')]},
  requirementBacklog:{name:'Issues',referenceName:'Microsoft.RequirementCategory',workItemTypes:[typeReference('Issue')]},
  portfolioBacklogs:[{name:'Epics',referenceName:'Microsoft.EpicCategory',workItemTypes:[typeReference('Epic')]}],
  bugWorkItems:{name:'Bugs',referenceName:'Microsoft.BugCategory',workItemTypes:[]},
  url:'https://dev.azure.com/fabrikam/'+azureProject.id+'/_apis/work/processconfiguration',
};
const node=(id:number,name:string,structureType:'area'|'iteration',extra:Record<string,unknown>={})=>({id,
  identifier:'d5d98099-47ac-468a-9579-c059c90b'+String(id).padStart(4,'0').slice(-4),name,structureType,hasChildren:false,
  path:'\\'+azureProject.name+'\\'+(structureType==='area'?'Area':'Iteration')+(name===azureProject.name?'':'\\'+name),...extra,
  url:'https://dev.azure.com/fabrikam/'+azureProject.id+'/_apis/wit/classificationNodes/'+name});
const areas={...node(126390,azureProject.name,'area'),hasChildren:true,children:[node(areaId,'Web','area')]};
// An iteration without dates has no "attributes" at all, as "Release 3" in the documented tree.
export const iterations=[node(iterationId,'Sprint 1','iteration',{attributes:{startDate:'2025-01-13T00:00:00Z',finishDate:'2025-01-24T00:00:00Z'}}),
  node(126393,'Backlog','iteration')];

function matches(item:FixtureWorkItem,query:string,now:Date) {
  const after=/\[System\.Id\] > (\d+)/u.exec(query)?.[1];
  const list=/\[System\.Id\] IN \(([\d,]+)\)/u.exec(query)?.[1];
  const changed=/\[System\.ChangedDate\] >= '([^']+)'/u.exec(query)?.[1];
  return (after===undefined || item.id>Number(after)) && (list===undefined || list.split(',').map(Number).includes(item.id)) &&
    (changed===undefined || Date.parse(String(item.fields['System.ChangedDate']))>=Date.parse(changed)) &&
    Date.parse(String(item.fields['System.CreatedDate']))<=now.getTime();
}

async function body(req:IncomingMessage) {
  const chunks:Buffer[]=[];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

// https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/update?view=azure-devops-rest-6.0: add sets a field,
// remove clears it, and a failed test on /rev rejects the whole document.
async function update(req:IncomingMessage,res:import('node:http').ServerResponse,state:State,item:FixtureWorkItem,path:string,query:string,base:string) {
  const operations=await body(req) as {op:string;path:string;value?:unknown}[];
  state.patches.push({path,query,contentType:req.headers['content-type'],operations});
  if (state.writeStatus!==200) {res.writeHead(state.writeStatus,state.writeStatus===429?{'Retry-After':state.retryAfter}:{}).end();return;}
  if (operations.some(operation=>operation.op==='test' && operation.path==='/rev' && operation.value!==item.rev)) {
    res.writeHead(412,{'content-type':'application/json'}).end(JSON.stringify({message:'TF26071: This work item has been changed by someone else since you opened it.'}));
    return;
  }
  for (const operation of operations) {
    const field=/^\/fields\/(.+)$/u.exec(operation.path)?.[1];
    if (!field) continue;
    if (operation.op==='add') item.fields[field]=operation.value;
    if (operation.op==='remove') delete item.fields[field];
  }
  item.rev++;
  item.fields['System.ChangedDate']='2025-01-20T09:00:00Z';
  res.writeHead(200,{'content-type':'application/json; charset=utf-8; api-version=6.0'})
    .end(JSON.stringify({id:item.id,rev:item.rev,fields:item.fields,url:base+'/_apis/wit/workItems/'+item.id}));
}

function serve(state:State,base:string) {
  return async (req:IncomingMessage,res:import('node:http').ServerResponse)=>{
    const url=new URL(req.url!,'http://fixture.invalid');
    state.authorization.push(req.headers.authorization);
    const json=(value:unknown)=>res.writeHead(200,{'content-type':'application/json; charset=utf-8; api-version=6.0'}).end(JSON.stringify(value));
    if (state.status!==200) {res.writeHead(state.status,state.status===429?{'Retry-After':state.retryAfter}:{}).end();return;}
    if (state.refuse?.(url.pathname) || state.budget!==undefined && state.budget--<=0) {res.writeHead(429,{'Retry-After':state.retryAfter}).end();return;}
    if (req.headers.authorization!=='Basic '+Buffer.from(':'+token).toString('base64')) {res.writeHead(401).end();return;}
    const prefix='/'+organization;
    const path=url.pathname.startsWith(prefix)?url.pathname.slice(prefix.length):url.pathname;
    const scoped=/^\/([0-9a-f-]{36})\/_apis\/(.+)$/u.exec(path);
    const project=scoped?.[1],route=scoped?.[2]??path.replace(/^\/_apis\//u,'');
    const version=url.searchParams.get('api-version');
    const inProject=(item:FixtureWorkItem)=>item.project===project;
    if (!project && route==='projects') {
      const skip=Number(url.searchParams.get('$skip')??0),top=Number(url.searchParams.get('$top')??100);
      const all=[azureProject,otherProject].slice(skip,skip+top);
      return json({count:all.length,value:all});
    }
    if (!project && route==='projects/'+azureProject.id) return json({...azureProject,capabilities:{},_links:{}});
    if (project!==azureProject.id) return res.writeHead(404).end();
    if (route==='wit/wiql' && req.method==='POST') {
      const {query}=await body(req) as {query:string};
      state.wiql.push(query);
      const top=Number(url.searchParams.get('$top')??20000);
      const found=state.items.filter(item=>inProject(item) && matches(item,query,state.now)).sort((a,b)=>a.id-b.id).slice(0,top);
      return json({queryType:'flat',queryResultType:'workItem',asOf:state.now.toISOString(),
        columns:[{referenceName:'System.Id',name:'ID',url:'https://dev.azure.com/fabrikam/_apis/wit/fields/System.Id'}],
        sortColumns:[{field:{referenceName:'System.Id',name:'ID',url:'https://dev.azure.com/fabrikam/_apis/wit/fields/System.Id'},descending:false}],
        workItems:found.map(item=>({id:item.id,url:base+'/_apis/wit/workItems/'+item.id}))});
    }
    if (route==='wit/workitemsbatch' && req.method==='POST') {
      const request=await body(req) as {ids:number[];fields?:string[];'$expand'?:string};
      const value=request.ids.map(id=>state.items.find(item=>item.id===id)).filter(item=>item!==undefined).map(item=>{
        const fields=request.fields?Object.fromEntries(Object.entries(item.fields).filter(([key])=>request.fields!.includes(key))):item.fields;
        return {id:item.id,rev:item.rev,fields,...item.multilineFieldsFormat && {multilineFieldsFormat:item.multilineFieldsFormat},...request.$expand==='Relations' && item.relations.length>0 && {relations:item.relations},
          url:base+'/_apis/wit/workItems/'+item.id};
      });
      return json({count:value.length,value});
    }
    const single=/^wit\/workitems\/(\d+)$/u.exec(route);
    if (single) {
      const item=state.items.find(row=>row.id===Number(single[1]));
      if (!item) return res.writeHead(404).end();
      if (req.method!=='PATCH') state.beforeItem?.(item.id);
      if (req.method==='PATCH') return update(req,res,state,item,url.pathname,url.search,base);
      return json({id:item.id,rev:item.rev,fields:item.fields,...item.multilineFieldsFormat && {multilineFieldsFormat:item.multilineFieldsFormat},...item.relations.length>0 && {relations:item.relations},url:base+'/_apis/wit/workItems/'+item.id});
    }
    const commentRoute=/^wit\/workItems\/(\d+)\/comments(?:\/(\d+))?$/u.exec(route);
    if (commentRoute && version==='6.0-preview.3') {
      // https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/comments/get-comment: the HTML of a Markdown comment comes only with $expand.
      const rendered=url.searchParams.get('$expand')==='renderedText';
      const shown=<T extends {renderedText?:string}>({renderedText,...row}:T)=>rendered && renderedText!==undefined?{...row,renderedText}:row;
      const rows=(Number(commentRoute[1])===102?state.comments:[]) as (typeof state.comments[number] & {renderedText?:string})[];
      if (commentRoute[2]) {
        const row=rows.find(c=>c.commentId===Number(commentRoute[2]));
        return row?json(shown(row)):res.writeHead(404).end();
      }
      const start=Number(url.searchParams.get('continuationToken')??0),page=rows.slice(start,start+(state.commentsPerPage??200)),end=start+page.length;
      return json({totalCount:rows.length,count:page.length,comments:page.map(shown),...end<rows.length && {continuationToken:String(end)}});
    }
    const file=/^wit\/attachments\/([0-9a-f-]{36})$/u.exec(route);
    if (file) {
      const bytes=state.files.get(file[1]!);
      if (!bytes) return res.writeHead(404).end();
      state.downloads++;
      return res.writeHead(200,{'content-type':'application/octet-stream',...!state.streamed && {'content-length':bytes.length}}).end(bytes);
    }
    if (route==='wit/workitemtypes') return json({count:types.length,
      value:types.map(type=>({...type,fields:type.fields.filter(field=>!state.closedFields.has(field.referenceName))}))});
    const statesRoute=/^wit\/workitemtypes\/([^/]+)\/states$/u.exec(route);
    if (statesRoute && version==='6.0-preview.1') return json({count:states.length,value:states});
    if (route==='work/processconfiguration' && version==='6.0-preview.1') return json(processConfiguration);
    if (route==='wit/fields') return json({count:fieldCatalogue.length,value:fieldCatalogue});
    if (route==='wit/classificationnodes/Areas') return json(areas);
    if (route==='wit/classificationnodes/Iterations') 
      return json({...node(126389,azureProject.name,'iteration'),hasChildren:true,children:iterations});
    res.writeHead(404).end();
  };
}

export async function azureDevOpsFixture(t:TestContext) {
  let state:State|undefined;
  const origin=await localSourceServer(t,(req,res)=>{void serve(state!,origin+'/'+organization)(req,res);});
  state=azureFixtureState(origin+'/'+organization);
  return {state,base:origin+'/'+organization};
}
