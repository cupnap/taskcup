import {plainTextDocument} from '../../packages/shared/src/modules/document/plain.ts';
import {ClientError,encoded,isId,issuePath,parsedIssue,parsedPage,subjectText,type ClientRequest,type Issue} from '../shared/taskcup.ts';
import type {IdeTransitionField} from '../../packages/shared/src/modules/ide/schemas.ts';

export type Choice={id:string;name:string};
export type Transition=Choice & {requiresFields:boolean};
export type TransitionField=IdeTransitionField;
export type TransitionInput={expectedStatusId:string;expectedUpdatedAt:string;fields:TransitionField[]};
export type FieldValue=string|string[]|number;
export type Comment={id:string;body:string;author:string};
const kinds=new Set([
  'text','textarea','number','date','datetime','select','multiselect','user','users','labels','url','version','versions',
  'cascade','radio','checkboxes','group','groups','project','readonly','hidden-switch','assignee',
]);
const coreFields=new Set(['title','description','priorityId','resolutionId','assigneeId','dueDate','labels']);

export const myQuery='assignee = currentUser() ORDER BY updated DESC';
export const projectOptions=(projectId:string):ClientRequest=>({path:'/api/projects/'+projectId+'/issue-options',method:'GET'});
export const transitions=(key:string):ClientRequest=>({path:issuePath(key)+'/transitions',method:'GET'});

export function tqlQuery(input:string,cursor?:string):ClientRequest {
  const q=input.trim();
  if (!q || q.length>8192 || /[\0\p{Cs}]/u.test(q)) throw new ClientError(400);
  return {path:'/api/query/search?'+encoded({q,limit:'20',...cursor&&{cursor}}),method:'GET'};
}

function record(input:unknown):Record<string,unknown> {
  if (input===null || typeof input!=='object' || Array.isArray(input)) throw new ClientError(502);
  return input as Record<string,unknown>;
}

function list<T>(data:unknown,parse:(value:unknown)=>T) {
  if (!Array.isArray(data)) throw new ClientError(502);
  return data.map(parse);
}

export function choice(data:unknown):Choice {
  const {id,name}=record(data);
  if (!isId(id) || typeof name!=='string') throw new ClientError(502);
  return {id,name};
}

export function issueTypes(data:unknown) {
  return list(record(data).types,value=>({...choice(value),subtask:record(value).subtask===true}))
    .filter(type=>!type.subtask);
}

export function transitionChoices(data:unknown) {
  return list(data,value=>{
    const screen=record(value).screen;
    const required=screen?record(screen).required:undefined;
    if (required!==undefined && (!Array.isArray(required) || required.some(value=>typeof value!=='string')))
      throw new ClientError(502);
    const fields=Array.isArray(required)?required:[];
    return {...choice(value),requiresFields:fields.length>0};
  });
}

export function issueStatus(data:unknown) {
  const value=record(data).statusId;
  if (!isId(value)) throw new ClientError(502);
  return {...parsedIssue(data),statusId:value};
}

export function createIssue(projectId:string,typeId:string,summary:string):ClientRequest {
  const title=subjectText(summary);
  if (!title || summary.trim().length>255 || !isId(projectId) || !isId(typeId)) throw new ClientError(400);
  return {path:'/api/projects/'+projectId+'/issues',method:'POST',body:{title,typeId}};
}

export function transitionFields(key:string,statusId:string):ClientRequest {
  return {path:issuePath(key)+'/ide/transition-fields?'+encoded({statusId}),method:'GET'};
}

export function parseTransitionFields(data:unknown):TransitionInput {
  const {expectedStatusId,expectedUpdatedAt,fields}=record(data);
  if (!isId(expectedStatusId) || typeof expectedUpdatedAt!=='string' || !Number.isFinite(Date.parse(expectedUpdatedAt)))
    throw new ClientError(502);
  return {expectedStatusId,expectedUpdatedAt,fields:list(fields,value=>{
    const {id,name,kind,options}=record(value);
    if (typeof id!=='string' || !(isId(id) || coreFields.has(id)) ||
        (name!==null && typeof name!=='string') || typeof kind!=='string' || !kinds.has(kind))
      throw new ClientError(502);
    return {id,name,kind:kind as TransitionField['kind'],options:list(options,option=>{
      const {parentId}=record(option);
      if (parentId!==undefined && !isId(parentId)) throw new ClientError(502);
      return {...choice(option),parentId};
    })};
  })};
}

export function transitionIssue(item:Issue & {statusId:string},target:Transition,screen?:{
  input:TransitionInput;fields:Record<string,FieldValue>;
}):ClientRequest {
  const path=issuePath(item.key);
  if (!screen) return {path,method:'PATCH',body:{statusId:target.id,expectedStatusId:item.statusId}};
  const {expectedStatusId,expectedUpdatedAt}=screen.input;
  if (expectedStatusId!==item.statusId) throw new ClientError(409);
  const core:Record<string,FieldValue>={},customFields:Record<string,FieldValue>={};
  for (const [id,value] of Object.entries(screen.fields)) {
    if (isId(id)) customFields[id]=value;
    else core[id]=value;
  }
  return {path:path+'/ide/transition',method:'PATCH',body:{statusId:target.id,expectedStatusId,
    expectedUpdatedAt,fields:{...core,...Object.keys(customFields).length>0&&{extensions:{customFields}}}}};
}

export function assignment(data:unknown) {
  const item=parsedIssue(data);
  const {assigneeId}=record(data);
  if (assigneeId!==null && !isId(assigneeId)) throw new ClientError(502);
  return {...item,assigneeId};
}

export function assignees(key:string,q:string,cursor?:string,statusId?:string):ClientRequest {
  return {path:issuePath(key)+'/ide/assignees?'+encoded({limit:'20',...q&&{q},...statusId&&{statusId},...cursor&&{cursor}}),method:'GET'};
}

export function assigneePage(data:unknown) {
  const {allowUnassigned}=record(data);
  if (typeof allowUnassigned!=='boolean') throw new ClientError(502);
  return {...parsedPage(data,choice),allowUnassigned};
}

export function assignIssue(item:ReturnType<typeof assignment>,assigneeId:string|null):ClientRequest {
  return {path:issuePath(item.key)+'/ide/assignee',method:'PATCH',body:{assigneeId,expectedAssigneeId:item.assigneeId}};
}

export function comments(key:string,cursor?:string):ClientRequest {
  return {path:issuePath(key)+'/comments?'+encoded({limit:'20',...cursor&&{cursor}}),method:'GET'};
}

export function comment(data:unknown):Comment {
  const {id,body,author}=record(data);
  const {name}=record(author);
  if (!isId(id) || typeof body!=='string' || typeof name!=='string') throw new ClientError(502);
  return {id,body,author:name};
}

export function commentRenderer(key:string):ClientRequest {
  return {path:issuePath(key)+'/ide/comment-renderer',method:'GET'};
}

export function parseCommentRenderer(data:unknown) {
  const {renderer}=record(data);
  if (renderer!=='plain' && renderer!=='rich') throw new ClientError(502);
  return renderer;
}

export function addComment(key:string,input:string,renderer:'rich'|'plain'):ClientRequest {
  const text=input.replace(/\r\n?/g,'\n');
  if (!text.trim() || text.length>20_000 || /[\0\p{Cs}]/u.test(text)) throw new ClientError(400);
  if (renderer==='plain') return {path:issuePath(key)+'/comments',method:'POST',body:{body:text}};
  const body=plainTextDocument(text);
  if (body.content.reduce((nodes,block)=>nodes+1+('content' in block?(block.content?.length??0):0),1)>10_000)
    throw new ClientError(400);
  return {path:issuePath(key)+'/comments',method:'POST',body:{body}};
}

export function fieldDirectory(projectId:string,kind:TransitionField['kind'],cursor?:string):ClientRequest {
  const directories={
    user:`/api/projects/${projectId}/members`,users:`/api/projects/${projectId}/members`,
    group:`/api/projects/${projectId}/custom-fields/picker/groups`,groups:`/api/projects/${projectId}/custom-fields/picker/groups`,
    version:`/api/projects/${projectId}/versions/options`,versions:`/api/projects/${projectId}/versions/options`,project:'/api/projects',
  };
  if (!(kind in directories) || !isId(projectId)) throw new ClientError(400);
  return {path:directories[kind as keyof typeof directories]+'?'+encoded({limit:'40',...cursor&&{cursor}}),method:'GET'};
}

export function directoryChoices(data:unknown) {
  const page=parsedPage(data,entry=>{
    const value=record(entry);
    return {...choice({...value,id:value.id??value.userId}),active:value.active!==false&&value.archived!==true};
  });
  return {...page,items:page.items.filter(item=>item.active)};
}

export function branchFromIssue(item:Issue) {
  const key=item.key.toUpperCase();
  const slug=item.title.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,Math.max(0,100-key.length))
    .replace(/-$/,'');
  return slug?key+'-'+slug:key;
}
