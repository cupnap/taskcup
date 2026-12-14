import {ApiError} from '../../core';
import {
  documentToAdf, documentToWiki, issueKeySchema, richDocumentSchema, wikiToDocument,
  type Issue, type IssueComment, type IssuePerson, type IssueStatus, type IssueTransition, type RichDocument,
} from '@taskcup/shared';
import type {JiraWriteFields} from './schemas';

export type ApiVersion = 2|3;
export function jiraLink(version:ApiVersion, path:string) {
  return new URL('/rest/api/'+version+path,process.env.APP_ORIGIN ?? 'http://localhost:5173').href;
}
export const issueLink = (version:ApiVersion,id:string) => jiraLink(version,'/issue/'+id);

const fieldInfo = {
  summary:['Summary','string'],description:['Description','string'],project:['Project','project'],
  issuetype:['Issue Type','issuetype'],status:['Status','status'],priority:['Priority','priority'],
  resolution:['Resolution','resolution'],reporter:['Reporter','user'],assignee:['Assignee','user'],
  parent:['Parent','issuelink'],labels:['Labels','array'],created:['Created','datetime'],
  updated:['Updated','datetime'],resolutiondate:['Resolved','datetime'],duedate:['Due Date','date'],
} as const;
type Field = keyof typeof fieldInfo;
const all = Object.keys(fieldInfo) as Field[];
const navigable = all.filter(field=>field!=='description' && field!=='parent');
export function selectFields(fields:string[]|undefined, detail = false): ReadonlySet<Field> {
  const defaults = detail ? all : navigable;
  const selection = new Set<Field>();
  const input = fields ?? (detail ? ['*all'] : ['*navigable']);
  if (input[0]?.startsWith('-')) defaults.forEach(field=>selection.add(field));
  for (const field of input) {
    if (field === '*all' || field === '*navigable') {
      (field==='*all' ? all : navigable).forEach(name=>selection.add(name));
    } else if (field.startsWith('-')) {
      selection.delete(field.slice(1).toLowerCase() as Field);
    } else if (Object.hasOwn(fieldInfo,field.toLowerCase())) {
      selection.add(field.toLowerCase() as Field);
    }
  }
  return selection;
}
export function expansions(expand:string|undefined) {
  return new Set(expand?.split(',').map(value=>value.trim()));
}
export function fieldMetadata(fields:ReadonlySet<Field>, expand:ReadonlySet<string>) {
  return {
    ...(expand.has('names') && {names:Object.fromEntries([...fields].map(name=>[name,fieldInfo[name][0]]))}),
    ...(expand.has('schema') && {schema:Object.fromEntries([...fields].map(name=>[name,{type:fieldInfo[name][1]}]))}),
  };
}

const categories = {
  todo:{id:2,key:'new',name:'To Do',colorName:'blue-gray'},
  in_progress:{id:4,key:'indeterminate',name:'In Progress',colorName:'yellow'},
  done:{id:3,key:'done',name:'Done',colorName:'green'},
};
export function statusView(status:Pick<IssueStatus,'id'|'name'|'category'>) {
  return {...named(status),statusCategory:categories[status.category]};
}
const named = (item:{id:string;name:string})=>({id:item.id,name:item.name});
function personView(version:ApiVersion, person:IssuePerson) {
  return {accountId:person.id,displayName:person.name,active:person.active!==false,
    ...(version===2 && {name:person.id,key:person.id})};
}
export function writeDocument(version:ApiVersion,value:string|RichDocument) {
  if (version===2 && typeof value==='string') return richDocumentSchema.parse(wikiToDocument(value));
  if (version===3 && typeof value!=='string') return value;
  throw new ApiError(400,'INVALID_INPUT',version===2 ? 'Jira REST v2 expects wiki text' : 'Jira REST v3 expects an Atlassian Document Format document');
}
export function issuePatch(fields:JiraWriteFields) {
  return {
    ...(fields.summary!==undefined && {title:fields.summary}),
    ...(fields.issuetype && {typeId:fields.issuetype.id}),
    ...(fields.priority && {priorityId:fields.priority.id}),
    ...(fields.assignee!==undefined && {assigneeId:fields.assignee && ('id' in fields.assignee ? fields.assignee.id : fields.assignee.accountId)}),
    ...(fields.parent!==undefined && {parentId:fields.parent?.id ?? null}),
    ...(fields.labels!==undefined && {labels:fields.labels}),
    ...(fields.duedate!==undefined && {dueDate:fields.duedate}),
    ...(fields.resolution!==undefined && {resolutionId:fields.resolution?.id ?? null}),
  };
}

export type IssueData = Pick<Issue,'id'|'key'|'title'|'descriptionDocument'|'assignee'|'author'|
  'parentId'|'labels'|'createdAt'|'updatedAt'|'resolvedAt'|'dueDate'> & {
  project:{id:string;key:string;name:string};
  type:Pick<Issue['type'],'id'|'name'|'subtask'>;
  status:Pick<Issue['status'],'id'|'name'|'category'>;
  priority:Pick<Issue['priority'],'id'|'name'>;
  resolution:Pick<NonNullable<Issue['resolution']>,'id'|'name'>|null;
};
export function issueView(version:ApiVersion,issue:IssueData,fields:ReadonlySet<Field>,expand:ReadonlySet<string>) {
  const fieldValues = {
    summary:issue.title, description:fields.has('description') ? documentView(version,issue.descriptionDocument) : null,
    project:issue.project, issuetype:{...named(issue.type),subtask:issue.type.subtask}, status:statusView(issue.status),
    priority:named(issue.priority),resolution:issue.resolution ? named(issue.resolution) : null,
    reporter:personView(version,issue.author),assignee:issue.assignee ? personView(version,issue.assignee) : null,
    parent:issue.parentId ? {id:issue.parentId} : null, labels:issue.labels,
    created:issue.createdAt,updated:issue.updatedAt,resolutiondate:issue.resolvedAt,duedate:issue.dueDate,
  };
  return {id:issue.id,key:issue.key,self:issueLink(version,issue.id),
    fields:Object.fromEntries([...fields].map(field=>[field,fieldValues[field]])),...fieldMetadata(fields,expand)};
}
export function createdIssueView(version:ApiVersion,id:string,key:string) {
  return {id,key:issueKeySchema.parse(key),self:issueLink(version,id)};
}
function documentView(version:ApiVersion,document:RichDocument) {
  return version===2 ? documentToWiki(document) : documentToAdf(document);
}
export function commentView(version:ApiVersion,comment:IssueComment) {
  return {
    id:comment.id,self:issueLink(version,comment.issueId)+'/comment/'+comment.id,
    author:personView(version,comment.author),body:documentView(version,comment.bodyDocument),
    created:comment.createdAt,updated:comment.editedAt ?? comment.createdAt,version:comment.version,
  };
}
const fieldMapping = new Map([
  ['title','summary'],['description','description'],['typeId','issuetype'],['priorityId','priority'],
  ['assigneeId','assignee'],['parentId','parent'],['labels','labels'],['dueDate','duedate'],['resolutionId','resolution'],
]);
export function transitionView(transition:IssueTransition & {transitionName?:string;requiredFields?:readonly string[]}, includeFields:boolean) {
  const required = new Set([...(transition.screen?.required ?? []),...(transition.requiredFields ?? [])]);
  const keys = new Set([...(transition.screen?.fields ?? []),...required]);
  return {
    id:transition.id,name:transition.transitionName ?? transition.name,to:statusView(transition),hasScreen:!!transition.screen,isAvailable:true,
    ...(includeFields && {fields:Object.fromEntries([...keys].flatMap(key=>{
      const field = fieldMapping.get(key) as Field|undefined;
      return field ? [[field,{
        required:required.has(key),name:fieldInfo[field][0],key:field,
        operations:['set'],schema:{type:fieldInfo[field][1]},
      }]] : [];
    }))}),
  };
}
