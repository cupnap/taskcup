import {taskcupPipeline, taskcupUnion,
  taskcupRecord, documentToAdf, entityPropertyKeySchema, entityPropertyValueSchema, idSchema, issueDescriptionSchema, issueKeySchema, projectKeySchema, richDocumentSchema,
  type Actor, type Issue, type IssuePatch, type IssueSummary,
} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError, parse} from '../../core';
import {restEntityRef,restExternalIds,restId,restInternalId,resolveProjectRestIds} from '../../core/rest-ids';
import {restIssueRef} from '../../core/rest-api';
import {issueResponseSchema} from './issue-schema';
import type {RestIssueLink} from './links';
import type {IssueConnection, IssueReader} from './reader';
import {restCommentPageSchema} from './rest-comment-view';

const id = idSchema.toLowerCase();
const reference = z.object({id}).strict();
const restReference = z.object({id:restEntityRef}).strict();
const projectSelector = taskcupUnion([restReference,z.object({key:taskcupPipeline(z.string().toUpperCase().pipe(projectKeySchema))}).strict()]);
const parentSelector = taskcupUnion([restReference,z.object({key:issueKeySchema}).strict()]);
export const assignee = taskcupUnion([z.object({accountId:id}).strict(),z.object({accountId:z.null()}).strict()]);

const editFields = z.object({
  summary:z.string().trim().min(1).max(255),
  description:taskcupUnion([richDocumentSchema,issueDescriptionSchema,z.null()]),
  issuetype:reference,
  priority:reference,
  assignee:taskcupUnion([assignee,reference,z.null()]),
  parent:parentSelector.nullable(),
  labels:z.array(z.string().trim().min(1).max(64)).max(30),
  duedate:z.string().date().nullable(),
  security:reference.nullable(),
  resolution:reference.nullable(),
}).partial().catchall(z.unknown().meta({documentCatchall:true}));
const operation = taskcupUnion([
  z.object({set:z.unknown().optional()}).strict(),z.object({add:z.unknown().optional()}).strict(),
  z.object({remove:z.unknown().optional()}).strict(),z.object({edit:z.unknown().optional()}).strict(),
]).refine(value=>Object.keys(value).length===1 && Object.values(value)[0]!==undefined,'Provide one operation and its value');
const updateOperations = taskcupRecord(z.string().min(1).max(80),operation.array().min(1).max(100));
const transition = z.object({id}).strict();
export const restIssueCreateBody = z.object({
  fields:editFields.extend({project:projectSelector}),
  update:updateOperations.optional(),
  transition:transition.optional(),
}).strict();
export const restIssueEditBody = z.object({fields:editFields.optional(),update:updateOperations.optional()}).strict();
export const restIssueTransitionBody = restIssueEditBody.extend({transition});

const extensionFields = [
  'components','fixVersions','affectedVersions','storyPoints','startDate','environment','epicName','epicColor','epicStatus',
] as const;
const jiraExtensionKey = (name:string) => name === 'affectedVersions' ? 'versions' : name;
const extensionNames = new Map<string,string>(extensionFields.map(key=>[jiraExtensionKey(key),key]));
export function restIssueExtensionKeys(fields?:readonly string[]) {
  const included = fields?.filter(key=>!key.startsWith('-'));
  if (!included?.length || included.some(key=>key==='*all' || key==='*navigable'))
    return new Set([...extensionFields,'customFields']);
  return new Set(included.flatMap(key=>{
    if (key.startsWith('customfield_')) return ['customFields'];
    const extension = extensionNames.get(key);
    return extension ? [extension] : [];
  }));
}
export const restCollections = {components:'components',fixVersions:'fixVersions',versions:'affectedVersions'} as const;
export const restCollectionResource = (field:string) => field==='components' ? 'project_components' as const : 'release_versions' as const;

async function extensionValue(key:string,value:unknown,client:IssueConnection,projectId:string) {
  if (!['components','fixVersions','affectedVersions'].includes(key)) return value;
  const refs = parse(restReference.array().max(100),value).map(({id})=>id);
  const ids = await resolveProjectRestIds(client,restCollectionResource(key),projectId,refs);
  return refs.map(id=>ids.get(id)!);
}

export function restFieldName(taskcupName: string) {
  if (idSchema.safeParse(taskcupName).success) return 'customfield_' + taskcupName;
  return taskcupToJiraFields.get(taskcupName) ?? taskcupName;
}

const taskcupToJiraFields = new Map(Object.entries({
  title:'summary', typeId:'issuetype', priorityId:'priority', assigneeId:'assignee', parentId:'parent',
  dueDate:'duedate', securityLevelId:'security', resolutionId:'resolution', statusId:'status', authorId:'reporter',
  createdAt:'created', updatedAt:'updated', resolvedAt:'resolutiondate', affectedVersions:'versions',
}));

type MappedIssuePatch = IssuePatch & {extensions?: Record<string,unknown>};

export async function writeFields(
  input: z.output<typeof restIssueEditBody>, actor:Actor, reader:IssueReader, client:IssueConnection, projectId:string,
): Promise<MappedIssuePatch> {
  const fields = {...input.fields};
  for (const [name,operations] of Object.entries(input.update ?? {})) {
    const [operation] = operations;
    if (operations.length!==1 || !operation || !('set' in operation) || Object.hasOwn(fields,name) || name==='project')
      throw new ApiError(400,'INVALID_INPUT','Each issue field must have one value');
    Object.defineProperty(fields,name,{value:operation.set,enumerable:true,configurable:true});
  }
  const {summary,description,issuetype,priority,assignee,parent,labels,duedate,security,resolution,...rest} = parse(editFields,fields);
  const patch: MappedIssuePatch = {
    title:summary, description:description === null ? '' : description, typeId:issuetype?.id, priorityId:priority?.id,
    assigneeId:assignee == null ? assignee : 'accountId' in assignee ? assignee.accountId : assignee.id, labels, dueDate:duedate,
    securityLevelId:security === null ? null : security?.id, resolutionId:resolution === null ? null : resolution?.id,
  };
  if (parent !== undefined) {
    const selector = parent && ('id' in parent ? {id:await restInternalId(client,'issues',parent.id)} : parent);
    patch.parentId = selector && (await reader.find(actor,selector,client)).id;
  }
  const extensions:Record<string,unknown> = {};
  const customFields:Record<string,unknown> = {};
  for (const [name,value] of Object.entries(rest)) {
    const key = extensionNames.get(name);
    if (key) extensions[key] = await extensionValue(key,value,client,projectId);
    else if (name.startsWith('customfield_')) customFields[parse(id,name.slice(12))] = value;
    else throw new ApiError(400,'INVALID_INPUT','Issue field is unsupported');
  }
  if (Object.keys(customFields).length) extensions.customFields = customFields;
  if (Object.keys(extensions).length) patch.extensions = extensions;
  return patch;
}

const field = z.string().min(1).max(80).regex(/^-?(?:\*(?:all|navigable)|[A-Za-z][A-Za-z0-9_-]*)$/);
const fieldList = z.array(field).max(100);
const fieldText = taskcupPipeline(taskcupPipeline(z.string().min(1).max(8192).transform(value=>value.split(','))).pipe(fieldList));
const propertyList = entityPropertyKeySchema.array().max(100);
const propertyText = taskcupPipeline(taskcupPipeline(z.string().min(1).max(8192).transform(value=>value.split(','))).pipe(propertyList));
const expandField = z.enum(['names','schema']);
const expandList = expandField.array().max(2);
const expandText = taskcupPipeline(taskcupPipeline(z.string().min(1).max(40).transform(value=>value.split(','))).pipe(expandList));
export const readIssueQuery = z.object({
  fields:fieldText.optional(),fieldsByKeys:z.enum(['true','false']).optional(),
  properties:propertyText.optional(),expand:expandText.optional(),
}).strict();
export const restBulkFetchBody = z.object({
  issueIdsOrKeys:z.array(restIssueRef).min(1).max(100),
  fields:fieldList.optional(),
  fieldsByKeys:z.boolean().optional(),
  properties:propertyList.optional(),
  expand:expandList.optional(),
}).strict();
export const restIssueExpansions = z.object({
  names:taskcupRecord(z.string(),z.string()).optional(),
  schema:taskcupRecord(z.string(),z.object({type:z.string(),system:z.string().optional(),custom:z.string().optional()}).strict()).optional(),
});

export const restPersonSchema = z.object({accountId:idSchema,displayName:z.string(),active:z.boolean().optional()}).strict();
const fieldsResponse = z.object({
  summary:z.string(),description:richDocumentSchema,project:z.object({id:restId,key:z.string()}).strict(),
  status:issueResponseSchema.shape.status,issuetype:issueResponseSchema.shape.type,priority:issueResponseSchema.shape.priority,
  assignee:restPersonSchema.nullable(),reporter:restPersonSchema,parent:z.object({id:restId}).strict().nullable(),labels:z.array(z.string()),
  duedate:z.string().nullable(),created:z.string(),updated:z.string(),resolutiondate:z.string().nullable(),
  resolution:issueResponseSchema.shape.resolution,comment:restCommentPageSchema,
}).partial().catchall(z.unknown().meta({documentCatchall:true}));
export const createdIssueSchema = z.object({id:restId.optional(),key:z.string(),self:z.string().optional()}).strict();
export const restIssueSchema = createdIssueSchema.extend({
  id:restId,self:z.string(),fields:fieldsResponse,properties:taskcupRecord(z.string(),entityPropertyValueSchema).optional(),
  ...restIssueExpansions.shape,
});
export const restPerson = ({id,name,active}:Issue['author']) => ({accountId:id,displayName:name,active});

export function createdIssue(issue:{id:string; key:string}) {
  return {id:issue.id,key:issue.key,self:'/rest/api/3/issue/'+issue.id};
}

function restCustomFieldValue(value: unknown) {
  if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'doc') return value;
  const parsed = richDocumentSchema.safeParse(value);
  if (!parsed.success) return value;
  const adf = documentToAdf(parsed.data);
  return adf === parsed.data ? value : adf;
}

export function selectionFields(issue: IssueSummary & Partial<Pick<Issue,'descriptionDocument'|'resolution'>>, selected?:string[]) {
  const fields: Record<string,unknown> = {
    summary:issue.title, ...(issue.descriptionDocument && {description:documentToAdf(issue.descriptionDocument)}), project:{id:issue.projectId,key:issue.key.split('-')[0]},
    status:issue.status, issuetype:issue.type, priority:issue.priority,
    assignee:issue.assignee && restPerson(issue.assignee), reporter:restPerson(issue.author),
    parent:issue.parentId && {id:issue.parentId}, labels:issue.labels, duedate:issue.dueDate,
    created:issue.createdAt, updated:issue.updatedAt, resolutiondate:issue.resolvedAt, resolution:issue.resolution ?? null,
  };
  for (const key of extensionFields) {
    const value = issue.extensions?.[key];
    if (value !== undefined) fields[jiraExtensionKey(key)] = value;
  }
  const custom = issue.extensions?.customFields;
  if (custom && typeof custom === 'object' && !Array.isArray(custom))
    for (const [id,value] of Object.entries(custom)) if (idSchema.safeParse(id).success) fields['customfield_'+id] = restCustomFieldValue(value);
  const include = new Set(selected?.filter(key=>!key.startsWith('-')));
  const excludes = new Set(selected?.filter(key=>key.startsWith('-')).map(key=>key.slice(1)));
  const all = !selected?.length || !include.size || include.has('*all') || include.has('*navigable');
  return {...createdIssue(issue), fields:Object.fromEntries(Object.entries(fields)
    .filter(([key])=>!excludes.has(key) && (all || include.has(key))))};
}

type IssuePresentation = ReturnType<typeof selectionFields>;
export async function publicIssueIds<T extends IssuePresentation>(client:IssueConnection, items:T[]):Promise<T[]> {
  const referenced = (item:T,field:string) => item.fields[field] as {id:string}|null|undefined;
  const linksOf = (item:T) => (item.fields.issuelinks ?? []) as RestIssueLink[];
  const issues = await restExternalIds(client,'issues',items.flatMap(item=>[
    item.id,...(referenced(item,'parent') ? [referenced(item,'parent')!.id] : []),
    ...linksOf(item).flatMap(({issue,issueExternal})=>issueExternal===null ? [issue.id] : []),
  ]));
  const links = await restExternalIds(client,'issue_links',items.flatMap(item=>
    linksOf(item).flatMap(({id,external})=>external===null ? [id] : [])));
  const projects = await restExternalIds(client,'projects',items.flatMap(item=>referenced(item,'project') ? [referenced(item,'project')!.id] : []));
  const componentsOf = (item:T) => (item.fields.components ?? []) as {id:string;name:string}[];
  const versionsOf = (item:T,field:'fixVersions'|'versions') => (item.fields[field] ?? []) as string[];
  const components = await restExternalIds(client,'project_components',items.flatMap(item=>componentsOf(item).map(({id})=>id)));
  const versions = await restExternalIds(client,'release_versions',items.flatMap(item=>[...versionsOf(item,'fixVersions'),...versionsOf(item,'versions')]));
  return items.flatMap(item=>{
    const id = issues.get(item.id);
    if (!id) return [];
    const fields = {...item.fields};
    const parent = referenced(item,'parent');
    const project = referenced(item,'project');
    if (parent) fields.parent = issues.has(parent.id) ? {id:issues.get(parent.id)!} : null;
    if (project) fields.project = {...project,id:projects.get(project.id)!};
    if (fields.issuelinks) fields.issuelinks = linksOf(item).flatMap(({id,external,issueExternal,type,outward,issue})=>{
      const linkId = external ?? links.get(id), issueId = issueExternal ?? issues.get(issue.id);
      return linkId && issueId ? [{id:linkId,type,[outward ? 'outwardIssue' : 'inwardIssue']:{...issue,id:issueId}}] : [];
    }).sort((left,right)=>Number(left.id)-Number(right.id));
    if (fields.components) fields.components = componentsOf(item).flatMap(component=>
      components.has(component.id) ? [{...component,id:components.get(component.id)!}] : [],
    );
    for (const field of ['fixVersions','versions'] as const) {
      if (fields[field]) fields[field] = versionsOf(item,field).flatMap(id=>versions.has(id) ? [{id:versions.get(id)!}] : []);
    }
    return [{...item,...createdIssue({id,key:item.key}),fields}];
  });
}
