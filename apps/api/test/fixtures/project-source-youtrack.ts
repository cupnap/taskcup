import type {TestContext} from 'node:test';
import {text} from 'node:stream/consumers';
import {localSourceServer} from './project-source-jira';

// Shapes follow the YouTrack REST API reference: every entity carries $type, timestamps are
// epoch milliseconds, and an attribute the server does not hold is absent rather than null.
export const served='Sat, 18 Jan 2025 15:30:45 GMT';
export const day=(n:number)=>Date.UTC(2025,0,n,9,30);
export const project={id:'0-7',shortName:'WH',name:'Warehouse',$type:'Project'};
const user=(id:string,login:string,fullName:string,email:string|null)=>({id,login,fullName,email,banned:false,$type:'User'});
export const people={jane:user('1-3','jane.doe','Jane Doe','jane.doe@example.test'),
  oleg:user('1-4','oleg','Олег Складской',null)};
const unlimited={$type:'UnlimitedVisibility'};
export const restrictedTo={id:'38-1',permittedGroups:[{id:'3-2',name:'Auditors',$type:'UserGroup'}],permittedUsers:[],$type:'LimitedVisibility'};
const fieldType=(id:string)=>({id,$type:'FieldType'});
const definition=(id:string,name:string,type:string)=>({id,name,fieldType:fieldType(type),$type:'CustomField'});
const element=(type:string)=>(id:string,name:string,extra:object={})=>({id,name,...extra,$type:type});
const state=element('StateBundleElement'),enumValue=element('EnumBundleElement'),version=element('VersionBundleElement'),owned=element('OwnedBundleElement');
export const states={open:state('69-1','Open',{isResolved:false,ordinal:0}),progress:state('69-2','In Progress',{isResolved:false,ordinal:1}),
  fixed:state('69-3','Fixed',{isResolved:true,ordinal:2})};
export const types={epic:enumValue('67-10','Epic',{ordinal:0}),task:enumValue('67-11','Task',{ordinal:1}),bug:enumValue('67-12','Bug',{ordinal:2})};
const priorities={major:enumValue('67-2','Major',{ordinal:1})};
const releases={first:version('133-19','2025.1',{released:true,archived:false,releaseDate:day(10),startDate:null,description:null,ordinal:0})};
const subsystems={stock:owned('95-1','Stock',{archived:false,description:'Inventory',ordinal:0})};
export const fields={
  state:definition('58-3','State','state[1]'),type:definition('58-2','Type','enum[1]'),priority:definition('58-1','Priority','enum[1]'),
  assignee:definition('58-4','Assignee','user[1]'),fix:definition('58-5','Fix versions','version[*]'),subsystem:definition('58-6','Subsystem','ownedField[1]'),
  due:definition('58-7','Due Date','date'),estimate:definition('58-8','Estimation','period'),dock:definition('58-9','Dock','string'),
  notes:definition('58-10','Release notes','text'),
};
const projectField=(id:string,type:string,field:object,values?:object[],bundle?:string)=>({id,field,canBeEmpty:true,isPublic:true,
  ...values && {bundle:{id:'b'+id,values,$type:bundle}},$type:type});
export const projectFields=[
  projectField('92-3','StateProjectCustomField',fields.state,Object.values(states),'StateBundle'),
  projectField('92-2','EnumProjectCustomField',fields.type,Object.values(types),'EnumBundle'),
  projectField('92-1','EnumProjectCustomField',fields.priority,Object.values(priorities),'EnumBundle'),
  projectField('94-0','UserProjectCustomField',fields.assignee),
  projectField('92-4','VersionProjectCustomField',fields.fix,Object.values(releases),'VersionBundle'),
  projectField('92-0','OwnedProjectCustomField',fields.subsystem,Object.values(subsystems),'OwnedBundle'),
  projectField('92-7','SimpleProjectCustomField',fields.due),
  projectField('92-8','PeriodProjectCustomField',fields.estimate),
  projectField('92-9','SimpleProjectCustomField',fields.dock),
  projectField('92-10','TextProjectCustomField',fields.notes),
];
const issueField=(type:string,projectFieldId:string,projectType:string,field:{id:string;name:string},value:unknown)=>({id:projectFieldId,name:field.name,value,
  projectCustomField:{id:projectFieldId,field,$type:projectType},$type:type});
export function customFields(values:{state:object;type:object;assignee?:object|null;fix?:object[];estimate?:number;dock?:string|null;notes?:string|null;due?:number|null}) {
  return [
    issueField('StateIssueCustomField','92-3','StateProjectCustomField',fields.state,values.state),
    issueField('SingleEnumIssueCustomField','92-2','EnumProjectCustomField',fields.type,values.type),
    issueField('SingleEnumIssueCustomField','92-1','EnumProjectCustomField',fields.priority,priorities.major),
    issueField('SingleUserIssueCustomField','94-0','UserProjectCustomField',fields.assignee,values.assignee??null),
    issueField('MultiVersionIssueCustomField','92-4','VersionProjectCustomField',fields.fix,values.fix??[]),
    issueField('SingleOwnedIssueCustomField','92-0','OwnedProjectCustomField',fields.subsystem,subsystems.stock),
    issueField('DateIssueCustomField','92-7','SimpleProjectCustomField',fields.due,values.due??null),
    issueField('PeriodIssueCustomField','92-8','PeriodProjectCustomField',fields.estimate,
      values.estimate===undefined?null:{id:'150-1',minutes:values.estimate,presentation:values.estimate+'m',$type:'PeriodValue'}),
    issueField('SimpleIssueCustomField','92-9','SimpleProjectCustomField',fields.dock,values.dock??null),
    issueField('TextIssueCustomField','92-10','TextProjectCustomField',fields.notes,
      values.notes==null?null:{id:'150-2',text:values.notes,markdownText:'<p>'+values.notes+'</p>',$type:'TextFieldValue'}),
  ];
}
const linkType={subtask:{id:'114-3',name:'Subtask',sourceToTarget:'parent for',targetToSource:'subtask of',directed:true,aggregation:true,readOnly:true,$type:'IssueLinkType'},
  depend:{id:'114-1',name:'Depend',sourceToTarget:'is required for',targetToSource:'depends on',directed:true,aggregation:false,readOnly:true,$type:'IssueLinkType'}};
const reference=(issue:{id:string;idReadable:string})=>({id:issue.id,idReadable:issue.idReadable,$type:'Issue'});
type Linked={id:string;idReadable:string};
export function youtrackIssue(n:number,values:{summary?:string;description?:string|null;created?:number;updated?:number;resolved?:number|null;
  parent?:Linked;requiredFor?:Linked[];tags?:string[];commentsCount?:number;attachments?:object[];visibility?:{$type:string};fields?:Parameters<typeof customFields>[0]}={}) {
  const id='2-'+(40+n);
  return {id,idReadable:'WH-'+n,numberInProject:n,summary:values.summary??'Поставка '+n,description:values.description??null,
    created:values.created??day(n),updated:values.updated??values.created??day(n),resolved:values.resolved??null,
    project,reporter:people.jane,visibility:values.visibility??unlimited,
    tags:(values.tags??[]).map((name,index)=>({id:'6-'+index,name,$type:'Tag'})),commentsCount:values.commentsCount??0,attachments:values.attachments??[],
    parent:{id:'pl-'+id,direction:'INWARD',linkType:linkType.subtask,issues:values.parent?[reference(values.parent)]:[],$type:'IssueLink'},
    links:[
      {id:'ls-'+id,direction:'INWARD',linkType:linkType.subtask,issues:values.parent?[reference(values.parent)]:[],$type:'IssueLink'},
      {id:'ld-'+id,direction:'OUTWARD',linkType:linkType.depend,issues:(values.requiredFor??[]).map(reference),$type:'IssueLink'},
    ],
    customFields:customFields(values.fields??{state:states.open,type:types.task}),$type:'Issue'};
}
export type YouTrackIssue=ReturnType<typeof youtrackIssue>;
export const comment=(id:string,text:string,created:number,visibility:object=unlimited,author:object=people.oleg)=>
  ({id,text,textPreview:text,created,updated:null,author,visibility,deleted:false,pinned:false,$type:'IssueComment'});
export const workItem=(id:string,minutes:number,date:number,text:string)=>({id,author:people.oleg,creator:people.oleg,text,textPreview:text,
  created:date,updated:null,date,duration:{id:'dv-'+id,minutes,presentation:minutes+'m',$type:'DurationValue'},$type:'IssueWorkItem'});
export const attachment=(id:string,name:string,bytes:Buffer,created:number,extra:{mimeType?:string;visibility?:object;comment?:object|null}={})=>({id,name,
  size:bytes.length,mimeType:extra.mimeType??'text/plain',extension:name.split('.').at(-1),created,updated:created,author:people.oleg,
  visibility:extra.visibility??unlimited,comment:extra.comment??null,removed:false,url:'/api/files/'+id+'?sign=fixture-signature&updated='+created,
  $type:'IssueAttachment'});
export const sprint={id:'109-1',name:'Январь',goal:'Разгрузить склад',start:day(1),finish:Date.UTC(2099,0,14),archived:false,isDefault:false,$type:'Sprint'};

export type YouTrackSource={
  issues:YouTrackIssue[];comments:Map<string,ReturnType<typeof comment>[]>;workItems:Map<string,ReturnType<typeof workItem>[]>;
  attachments:Map<string,ReturnType<typeof attachment>[]>;files:Map<string,Buffer>;sprintIssues:string[];
  status:number;retryAfter?:string;calls:{path:string;query:URLSearchParams;authorization?:string}[];
  writes?:{path:string;body:IssueUpdate}[];
  // Issues whose own endpoint answers 500 without Retry-After, as a server error on one damaged issue does.
  failing?:Set<string>;
  // Project custom fields marked private: the token owner reads them with Read Issue Private Fields.
  privateFields?:Set<string>;
};
type IssueUpdate={summary?:string;description?:string|null;customFields?:{id:string;name?:string;$type:string;value:unknown}[]};

type Selection=Map<string,Selection|null>;
function selection(fields:string) {
  const root:Selection=new Map(),stack=[root];
  let name='';
  const flush=(next?:Selection)=>{
    if (name.trim()) stack.at(-1)!.set(name.trim(),next??null);
    name='';
  };
  for (const char of fields) {
    if (char===',') flush();
    else if (char==='(') {const next:Selection=new Map();flush(next);stack.push(next);}
    else if (char===')') {flush();stack.pop();}
    else name+=char;
  }
  flush();
  return root;
}
// The server returns $type and only the requested attributes, so a missing request shows up as a missing value.
function pick(value:unknown,fields:Selection):unknown {
  if (Array.isArray(value)) return value.map(item=>pick(item,fields));
  if (!value || typeof value!=='object') return value;
  const source=value as Record<string,unknown>;
  const result:Record<string,unknown>={...'$type' in source && {$type:source.$type}};
  for (const [key,nested] of fields) if (key in source) result[key]=nested?pick(source[key],nested):scalar(source[key]);
  return result;
}
const scalar=(value:unknown)=>value && typeof value==='object'?pick(value,new Map()):value;

function window<T>(rows:T[],query:URLSearchParams) {
  const skip=Number(query.get('$skip')??0),top=Number(query.get('$top')??42);
  return rows.slice(skip,skip+top);
}

// https://www.jetbrains.com/help/youtrack/devportal/api-entity-ProjectCustomField.html: isPublic is false for a private field.
const visibleTo=<T extends object>(source:YouTrackSource,name:string,field:T)=>({...field,isPublic:!source.privateFields?.has(name)});
const withVisibility=(source:YouTrackSource,issue:YouTrackIssue)=>({...issue,customFields:issue.customFields.map(row=>
  source.privateFields?.has(row.name)?{...row,projectCustomField:visibleTo(source,row.name,row.projectCustomField)}:row)});

export async function youtrackFixture(t:TestContext,source:YouTrackSource) {
  return localSourceServer(t,(req,res)=>{
    const url=new URL(req.url!,'http://fixture.invalid');
    const query=url.searchParams;
    source.calls.push({path:url.pathname,query,authorization:req.headers.authorization});
    res.setHeader('Date',served);
    const json=(value:unknown)=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(pick(value,selection(query.get('fields')??''))));
    const error=(status:number,description:string)=>res.writeHead(status,{'content-type':'application/json',...source.retryAfter && {'Retry-After':source.retryAfter}})
      .end(JSON.stringify({error:status===401?'Unauthorized':'Forbidden',error_description:description}));
    if (source.status!==200) return error(source.status,'Request rejected');
    if (req.headers.authorization!=='Bearer perm:warehouse.reader') return error(401,'Invalid token');
    const path=url.pathname;
    const issue=(id:string)=>source.issues.find(row=>row.id===id || row.idReadable===id);
    if (path==='/api/admin/projects') return json(window([project],query));
    if (path==='/api/admin/projects/'+project.id) return json(project);
    if (path==='/api/admin/projects/'+project.id+'/customFields') return json(window(projectFields.map(row=>
      visibleTo(source,(row.field as {name:string}).name,row)),query));
    if (path==='/api/agiles') return json(window([{id:'108-0',name:'Склад',projects:[project],$type:'Agile'}],query));
    if (path==='/api/agiles/108-0/sprints') return json(window([sprint],query));
    if (path==='/api/agiles/108-0') return json({id:'108-0',sprints:[{...sprint,issues:source.sprintIssues.map(id=>({id,$type:'Issue'}))}],$type:'Agile'});
    if (path==='/api/issues') {
      const search=query.get('query')??'';
      if (!/^project: WH sort by: (created asc|updated desc)$/u.test(search)) return error(400,'Unsupported query '+search);
      const rows=search.endsWith('created asc')?[...source.issues].sort((a,b)=>a.created-b.created):[...source.issues].sort((a,b)=>b.updated-a.updated);
      return json(window(rows.map(row=>withVisibility(source,row)),query));
    }
    if (path==='/api/workItems') {
      const keys=(/^issue id: (.+)$/u.exec(query.get('query')??'')?.[1]??'').split(', ');
      const rows=keys.flatMap(key=>{
        const row=issue(key);
        return row?(source.workItems.get(row.id)??[]).map(item=>({...item,issue:{id:row.id,$type:'Issue'}})):[];
      });
      return json(window(rows,query));
    }
    const nested=/^\/api\/issues\/([^/]+)(?:\/(comments|attachments|timeTracking\/workItems))?$/u.exec(path);
    // https://www.jetbrains.com/help/youtrack/devportal/operations-api-issues.html: POST updates the issue and returns the requested fields.
    if (req.method==='POST') {
      void text(req).then(raw=>{
        const row=nested && !nested[2]?issue(decodeURIComponent(nested[1]!)):undefined;
        if (!row) return error(404,'Entity not found');
        const body=JSON.parse(raw) as IssueUpdate;
        const targets=(body.customFields??[]).map(field=>({field,target:row.customFields.find(entry=>entry.id===field.id && entry.$type===field.$type)}));
        if (targets.some(entry=>!entry.target)) return error(400,'Unknown custom field');
        source.writes?.push({path,body});
        if (body.summary!==undefined) row.summary=body.summary;
        if (body.description!==undefined) row.description=body.description;
        for (const {field,target} of targets) target!.value=field.value;
        row.updated=Date.now();
        return json(row);
      });
      return;
    }
    if (nested) {
      const row=issue(decodeURIComponent(nested[1]!));
      if (!row || row.visibility.$type==='LimitedVisibility' && nested[2]) return error(404,'Entity not found');
      if (!nested[2] && source.failing?.has(row.id)) return res.writeHead(500,{'content-type':'application/json'}).end(JSON.stringify({error:'Internal Server Error'}));
      if (nested[2]==='comments') return json(window(source.comments.get(row.id)??[],query));
      if (nested[2]==='attachments') return json(window(source.attachments.get(row.id)??[],query));
      if (nested[2]) return json(window(source.workItems.get(row.id)??[],query));
      return json(withVisibility(source,row));
    }
    const file=/^\/api\/files\/([^/]+)$/u.exec(path)?.[1];
    if (file && source.files.has(file) && query.get('sign')==='fixture-signature') {
      const bytes=source.files.get(file)!;
      return res.writeHead(200,{'content-type':'application/octet-stream','content-length':bytes.length}).end(bytes);
    }
    return error(404,'Entity not found');
  });
}
