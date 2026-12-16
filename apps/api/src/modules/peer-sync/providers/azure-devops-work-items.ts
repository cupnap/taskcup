import {z} from 'zod';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourceIssuePage,type SourcePerson,type SourceProject,
  type SourceRenderContext} from '../project-source';
import type {AzureDevOpsClient} from './azure-devops-http';
import {azurePlacements} from './azure-devops-hierarchy';
import {azureIssue,projectMember,type AzureRendering} from './azure-devops-issue';
import {identityRef,workItemFiles,workItemId,workItemShape,type WorkItem} from './azure-devops-records';
import {count,invalid,read,timestamp} from './source-http';

// A batch read returns up to 200 work items; 100 keeps a page of rich text well under the response limit.
const pageSize=100;
// ChangedDate is written in the same transaction as the revision. The overlap covers clock steps between pages.
const overlapMs=5*60*1000;
const queryResult=z.object({asOf:timestamp,workItems:z.array(z.object({id:workItemId})).max(pageSize)});
const batch=z.object({count,value:z.array(z.unknown())});
const windowShape=z.object({after:count,from:count.nullable(),until:count,project:z.string(),changes:z.boolean()}).strict();
const issueIdentity=z.object({id:z.string().regex(/^[1-9]\d{0,9}$/u)});

async function query(client:AzureDevOpsClient,project:SourceProject,conditions:string[]) {
  const wiql='SELECT [System.Id] FROM WorkItems WHERE '+['[System.TeamProject] = @project',...conditions].join(' AND ')+' ORDER BY [System.Id] ASC';
  const url=client.url(project.id,'wit/wiql',{timePrecision:'true','$top':String(pageSize)});
  const result=read(queryResult,await client.json(url,{body:{query:wiql}}));
  const ids=result.workItems.map(row=>row.id);
  if (ids.some((id,index)=>index>0 && id<=ids[index-1]!)) throw invalid();
  return {ids,asOf:Date.parse(result.asOf)};
}

export async function readWorkItems(client:AzureDevOpsClient,project:SourceProject,ids:number[],fields?:string[]) {
  if (!ids.length) return [];
  const body={ids,errorPolicy:'Omit',...fields?{fields}:{'$expand':'Relations'}};
  const {value}=read(batch,await client.json(client.url(project.id,'wit/workitemsbatch'),{body}));
  // An omitted item is returned as null.
  return value.filter(row=>row!==null);
}

async function attachmentMedia(context:AzureRendering,item:WorkItem) {
  const known=(await context.attachmentReferences?.([String(item.id)]))?.get(String(item.id));
  if (!known?.length) return;
  const files=workItemFiles(item).files;
  const media=new Map<string,string>();
  for (const {file,reference,localId} of known) if (files.has(file)) media.set(reference,localId);
  return media;
}

async function render(client:AzureDevOpsClient,project:SourceProject,raw:unknown[],context:SourceRenderContext,expected?:Set<string>) {
  const name=await client.projectName(project.id);
  const readable=raw.flatMap(value=>{
    const item=workItemShape.safeParse(value);
    return item.success?[item.data]:[];
  });
  const placements=await azurePlacements(client,project,name,readable,ids=>readWorkItems(client,project,ids));
  const rendering:AzureRendering={...context,baseUrl:client.base,placements};
  const parsed=parseRecords(raw,value=>{
    const item=read(workItemShape,value);
    if (expected && !expected.has(String(item.id))) throw invalid();
    if (!projectMember(item,name)) return {item,issue:{id:String(item.id),key:project.key+'-'+String(item.id),availability:'unavailable'} as SourceIssue};
    return {item,issue:azureIssue(item,project,rendering) as SourceIssue};
  });
  const items=parsed.items.map(row=>row.issue);
  if (!context.previewDetails) for (const [index,{item,issue}] of parsed.items.entries()) {
    if (issue.availability!=='available' || !issue.description.warnings.includes('unmapped-attachment')) continue;
    const attachments=await attachmentMedia(rendering,item);
    if (attachments?.size) items[index]=azureIssue(item,project,{...rendering,attachments});
  }
  return {items,problems:parsed.problems};
}

function continuation(page:string,project:string,changes:boolean) {
  try {
    const parsed=windowShape.parse(JSON.parse(page));
    if (parsed.project===project && parsed.changes===changes) return parsed;
  } catch { /* An unreadable checkpoint restarts the committed window. */ }
  throw new SourceFailure('invalid-cursor');
}

function watermarkTime(text:string) {
  if (!/^\d{1,15}$/u.test(text)) throw new SourceFailure('invalid-cursor');
  return Number(text);
}

export async function searchWorkItems(client:AzureDevOpsClient,project:SourceProject,cursor:SourceCheckpoint,context:SourceRenderContext,
  changes:boolean):Promise<SourceIssuePage> {
  const saved=cursor.page?continuation(cursor.page,project.id,changes):null;
  const from=saved?saved.from:cursor.watermark===null?null:watermarkTime(cursor.watermark);
  const after=saved?.after??0;
  const conditions=['[System.Id] > '+String(after)];
  if (changes && from!==null) conditions.push("[System.ChangedDate] >= '"+new Date(Math.max(0,from-overlapMs)).toISOString()+"'");
  const result=await query(client,project,conditions);
  // The first page fixes the window on the server's clock.
  const until=saved?.until??result.asOf;
  const page=await render(client,project,await readWorkItems(client,project,result.ids),context);
  const last=result.ids[result.ids.length-1];
  const next=result.ids.length===pageSize && last!==undefined?JSON.stringify({after:last,from,until,project:project.id,changes}):null;
  return {...page,next,watermark:changes && next?cursor.watermark:String(until)};
}

// Membership is checked by the query in the project's scope. A moved or deleted item is left out, as Jira's bulk read does.
export async function readWorkItemIssues(client:AzureDevOpsClient,project:SourceProject,issues:SourceIssueIdentity[],context:SourceRenderContext) {
  const ids=issues.map(issue=>Number(read(issueIdentity,issue).id));
  const present=new Set<string>();
  for (let start=0;start<ids.length;start+=pageSize) {
    const slice=ids.slice(start,start+pageSize);
    for (const id of (await query(client,project,['[System.Id] IN ('+slice.join(',')+')'])).ids) present.add(String(id));
  }
  return (await render(client,project,await readWorkItems(client,project,[...present].map(Number)),context,present)).items;
}

export async function readWorkItemIssue(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,context:SourceRenderContext) {
  const [row]=await readWorkItemIssues(client,project,[issue],context);
  if (!row) throw new SourceFailure('unavailable');
  return row;
}

const peopleFields=['System.Id','System.TeamProject','System.CreatedBy','System.AssignedTo','System.ChangedBy'];
const participants=z.object({id:workItemId,fields:z.object({'System.CreatedBy':identityRef.optional(),'System.AssignedTo':identityRef.optional(),
  'System.ChangedBy':identityRef.optional()})});

export async function workItemPeople(client:AzureDevOpsClient,project:SourceProject,cursor:string|null) {
  const after=cursor===null?0:Number(read(z.string().regex(/^\d{1,10}$/u),cursor));
  const {ids}=await query(client,project,['[System.Id] > '+String(after)]);
  const people=new Map<string,SourcePerson>();
  for (const raw of await readWorkItems(client,project,ids,peopleFields)) {
    const parsed=participants.safeParse(raw);
    if (!parsed.success) continue;
    const f=parsed.data.fields;
    for (const person of [f['System.CreatedBy'],f['System.AssignedTo'],f['System.ChangedBy']]) if (person) people.set(person.id,person);
  }
  const last=ids[ids.length-1];
  return {items:[...people.values()],next:ids.length===pageSize && last!==undefined?String(last):null};
}

export type {WorkItem};
