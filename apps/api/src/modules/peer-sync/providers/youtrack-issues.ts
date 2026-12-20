import {z} from 'zod';
import type {SourceFieldValue,SourceIssueEnvironment} from '../project-environment';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourcePerson,type SourceProject,type SourceRenderContext} from '../project-source';
import {count,invalid,read,sourceEnum} from './source-http';
import {assignRoles,definitionFields,elementIds,elementValue,fallbackType,fieldDefinition,fieldKind,fieldValue,openStatus,privateField,valueFields,type FieldRole} from './youtrack-fields';
import {entityId,instant,limited,millis,pageSize,person,personFields,projectFields,projectShape,visibility,visibilityFields,type YouTrackClient} from './youtrack-http';
import {youtrackPlacements,type YouTrackPlacement} from './youtrack-hierarchy';
import {linkedFields,maybeCut,needsWholeLists,wholeIssue,type NestedLists} from './youtrack-nested';
import {renderWithinBudget} from './record-budget';
import {openTag,tagFields,tagShape} from './youtrack-tags';
import {issueSprints,type SprintMembership} from './youtrack-sprints';
import {youtrackMarkup} from './youtrack-text';
import {mergeState} from './writeback-text';
import {sourceLabels} from './source-labels';

export type YouTrackSession={client:YouTrackClient;sprints:(project:SourceProject)=>Promise<SprintMembership>};
type Rendering=SourceRenderContext & {worklogs?:Map<string,number>;sprints?:ReadonlyMap<string,string[]>;placements?:ReadonlyMap<string,YouTrackPlacement>};

export const readableKey=z.string().max(266).regex(/^[A-Za-z][A-Za-z0-9_]*-[1-9][0-9]{0,9}$/u).transform(key=>key.toUpperCase());
const linked=z.object({id:entityId,idReadable:readableKey}).transform(({id,idReadable})=>({id,key:idReadable}));
const file=z.object({id:entityId,name:z.string().min(1).max(255),removed:z.boolean().nullish(),visibility});
const customField=z.object({value:z.unknown(),projectCustomField:z.object({isPublic:z.boolean().nullish(),field:fieldDefinition}).nullish()});
const basic=z.object({id:entityId,idReadable:readableKey,project:z.object({id:entityId}),visibility});
const full=basic.extend({summary:z.string().min(1),description:z.string().nullish(),usesMarkdown:z.boolean().nullish(),created:millis,updated:millis.nullish(),resolved:millis.nullish(),
  reporter:person.nullish(),tags:z.array(tagShape).nullish(),commentsCount:count.nullish(),attachments:z.array(file).nullish(),
  parent:z.object({issues:z.array(linked).nullish()}).nullish(),
  links:z.array(z.object({direction:sourceEnum(['OUTWARD','INWARD','BOTH'],'BOTH'),issues:z.array(linked).nullish(),
    linkType:z.object({id:entityId,name:z.string().min(1).max(255),aggregation:z.boolean().nullish()}).nullish()})).nullish(),
  customFields:z.array(customField).nullish()});
const nested={tags:tagFields,attachments:'id,name,removed,visibility('+visibilityFields+')',
  links:'id,direction,linkType(id,name,aggregation),issues('+linkedFields+')',
  customFields:'value('+valueFields+'),projectCustomField(isPublic,field('+definitionFields+'))'} satisfies NestedLists;
const issueFields=['id','idReadable','summary','description','usesMarkdown','created','updated','resolved','project(id)',
  'reporter('+personFields+')','visibility('+visibilityFields+')','commentsCount','parent(issues('+linkedFields+'))',
  ...Object.entries(nested).map(([name,fields])=>name+'('+fields+')')].join(',');
// Default YouTrack link types expressed as Taskcup link directions.
const linkKinds:Record<string,string>={relates:'relates',depend:'blocks',duplicate:'duplicates'};
const overlapMs=5*60*1000;
const windowShape=z.object({skip:count,from:count.nullable(),until:count,project:entityId,shortName:z.string().min(1).max(250),changes:z.boolean(),
  last:z.number().int().safe(),seen:z.array(entityId).max(pageSize)}).strict();
// Pages overlap by this many rows, so issues that left the project before the offset shift no unread issue past it.
const overlap=10;
const ordered=z.object({id:entityId,created:millis,updated:millis.nullish()});

function customValues(fields:z.infer<typeof customField>[]) {
  const definitions=fields.flatMap(f=>f.projectCustomField?[{...f.projectCustomField.field,value:f.value,isPublic:f.projectCustomField.isPublic}]:[]);
  const roles=assignRoles(definitions);
  const byRole=new Map<FieldRole,unknown>(),hidden=new Set<FieldRole>();
  for (const [id,role] of roles) {
    const definition=definitions.find(d=>d.id===id)!;
    if (privateField(definition)) hidden.add(role);
    byRole.set(role,hidden.has(role)?null:definition.value);
  }
  return {definitions,roles,byRole,hidden};
}

function environmentValues(values:ReturnType<typeof customValues>,issueId:string,context:Rendering):SourceIssueEnvironment|undefined {
  const environment=context.environment;
  if (!environment) return;
  const known=new Map(environment.fields?.map(f=>[f.id,f]));
  const fields:Record<string,SourceFieldValue>=Object.create(null) as Record<string,SourceFieldValue>;
  for (const definition of values.definitions) {
    const field=known.get(definition.id);
    if (!field || field.readable===false || privateField(definition) || values.roles.has(definition.id)) continue;
    const parsed=fieldValue(fieldKind(definition.type),definition.value,context);
    if (parsed!==undefined) fields[field.id]=parsed;
  }
  const result:SourceIssueEnvironment={fields};
  for (const [role,target] of [['fixVersions','fixVersions'],['affectedVersions','affectedVersions'],['components','components']] as const) {
    if (!values.byRole.has(role)) continue;
    const ids=elementIds(values.byRole.get(role));
    if (ids) result[target]=ids;
  }
  if (environment.sprints && context.sprints) result.sprints=context.sprints.get(issueId)??[];
  return result;
}

function participants(values:ReturnType<typeof customValues>,reporter:SourcePerson|null) {
  const people=new Map<string,SourcePerson>(reporter?[[reporter.id,reporter]]:[]);
  for (const definition of values.definitions) {
    if (fieldKind(definition.type)!=='people' || privateField(definition)) continue;
    for (const raw of Array.isArray(definition.value)?definition.value:[definition.value]) {
      const parsed=person.safeParse(raw);
      if (parsed.success) people.set(parsed.data.id,parsed.data);
    }
  }
  return [...people.values()];
}

export function convertIssue(raw:unknown,project:SourceProject,context:Rendering):SourceIssue {
  const {id,idReadable:key,project:owner,visibility:audience}=read(basic,raw);
  if (owner.id!==project.id) return {id,key,availability:'unavailable'};
  if (limited(audience)) return {id,key,availability:'restricted'};
  const f=read(full,raw);
  const values=customValues(f.customFields??[]);
  const status=elementValue(values.byRole.get('status'));
  const type=elementValue(values.byRole.get('type'));
  const priority=elementValue(values.byRole.get('priority'));
  const assignee=person.nullable().safeParse(values.byRole.get('assignee')??null);
  const due=values.byRole.get('dueDate');
  if (status===undefined || type===undefined || priority===undefined || !assignee.success) throw invalid();
  const environment=environmentValues(values,id,context);
  const tags=f.tags??[],open=tags.filter(tag=>openTag(tag,project.id));
  const privateValues=[...(['status','type','priority','dueDate'] as const).filter(role=>values.hidden.has(role)),...open.length<tags.length?['labels' as const]:[]];
  // The resolution date follows State, so a private State shows neither.
  const missingStatus=f.resolved!=null && !values.hidden.has('status')?{id:'youtrack-resolved',name:'Resolved'}:openStatus;
  // The API has no further page for the values of one field.
  const incomplete=values.definitions.filter(field=>maybeCut(field.value) && !privateField(field)).map(field=>field.id);
  const reporter=f.reporter??null,placed=context.placements?.get(id);
  return {id,key,availability:'available',...environment && {environment},...privateValues.length && {privateValues},
    ...incomplete.length && {incompleteFields:incomplete},participants:participants(values,reporter),
    title:f.summary,description:{...youtrackMarkup(f.description,f.usesMarkdown,context),pairText:f.description??''},created:instant.parse(f.created),updated:instant.parse(f.updated??f.created),
    author:reporter,creator:reporter,assignee:assignee.data,
    type:placed?.type??type??fallbackType,
    status:status??missingStatus,
    priority,parent:placed?placed.parent:f.parent?.issues?.[0]??null,
    ...sourceLabels(open.map(tag=>tag.name)),
    dueDate:typeof due==='number'?new Date(due).toISOString().slice(0,10):null,
    comments:f.commentsCount??0,attachments:(f.attachments??[]).filter(a=>!a.removed).length,worklogs:context.worklogs?.get(id)??1,
    links:(f.links??[]).flatMap(link=>{
      if (!link.linkType || link.linkType.aggregation) return [];
      const name=linkKinds[link.linkType.name.toLowerCase()]??link.linkType.name;
      return (link.issues??[]).map(other=>({type:{id:link.linkType!.id,name},inward:link.direction==='INWARD',other}));
    }),...mergeState(context,{markup:f.usesMarkdown===false?'verbatim':'markdown',text:f.description??''})};
}

async function worklogCounts(client:YouTrackClient,issues:{id:string;idReadable:string}[]) {
  const counts=new Map<string,number>(issues.map(issue=>[issue.id,0]));
  if (!issues.length) return counts;
  const row=z.object({issue:z.object({id:entityId})});
  try {
    for (let skip=0;;) {
      const page=await client.page('workItems','id,issue(id)',skip,row,{query:'issue id: '+issues.map(i=>i.idReadable).join(', ')});
      for (const item of page.items) if (counts.has(item.issue.id)) counts.set(item.issue.id,counts.get(item.issue.id)!+1);
      if (!page.more) return counts;
      skip+=page.rows.length;
    }
  } catch (error) {
    // Without a time-tracking summary each issue reads its own work item page.
    if (error instanceof SourceFailure && ['unavailable','invalid-response'].includes(error.reason)) return undefined;
    throw error;
  }
}

function fileReferences(raw:unknown,known:{file:string;reference:string;localId:string}[]) {
  const files=new Set((z.object({attachments:z.array(file).nullish()}).safeParse(raw).data?.attachments??[])
    .filter(a=>!a.removed && !limited(a.visibility)).map(a=>a.id));
  const result=new Map<string,string>(),ambiguous=new Set<string>();
  for (const {file:id,reference,localId} of known) if (files.has(id)) {
    if (result.has(reference)) ambiguous.add(reference);
    result.set(reference,localId);
  }
  for (const reference of ambiguous) result.delete(reference);
  return result;
}

async function renderIssues(session:YouTrackSession,listed:unknown[],project:SourceProject,context:SourceRenderContext) {
  const visible:z.infer<typeof basic>[]=[],raw:unknown[]=[];
  for (const row of listed) {
    const parsed=basic.safeParse(row);
    const readable=parsed.success && parsed.data.project.id===project.id && !limited(parsed.data.visibility);
    if (readable) visible.push(parsed.data);
    raw.push(readable?await wholeIssue(session.client,row,nested):row);
  }
  const worklogs=await worklogCounts(session.client,visible);
  const placements=await youtrackPlacements(session.client,project,raw);
  const rendering:Rendering={...context,placements,...worklogs && {worklogs},...Boolean(context.environment?.sprints?.length) && {sprints:await issueSprints(session.client,await session.sprints(project),visible.map(issue=>issue.id))}};
  const parsed=parseRecords(raw,row=>({raw:row,issue:convertIssue(row,project,rendering)}));
  const items=parsed.items.map(row=>row.issue);
  const pending=items.filter(i=>i.availability==='available' && i.description.warnings.includes('unmapped-attachment'));
  if (pending.length && context.attachmentReferences && !context.previewDetails) {
    const references=await context.attachmentReferences(pending.map(i=>i.id));
    for (const [index,row] of parsed.items.entries()) {
      const known=references.get(row.issue.id);
      if (!known?.length) continue;
      const attachments=fileReferences(row.raw,known);
      if (attachments.size) items[index]=convertIssue(row.raw,project,{...rendering,attachments});
    }
  }
  return {items,problems:parsed.problems};
}

function continuation(page:string,project:string,changes:boolean) {
  try {
    const parsed=windowShape.parse(JSON.parse(page));
    if (parsed.project===project && parsed.changes===changes) return parsed;
  } catch { /* An expired checkpoint restarts the same committed window. */ }
  throw new SourceFailure('invalid-cursor');
}

function watermarkTime(text:string) {
  if (!/^\d{1,15}$/u.test(text)) throw new SourceFailure('invalid-cursor');
  return Number(text);
}

export async function currentProject(client:YouTrackClient,project:SourceProject) {
  const current=read(projectShape,await client.get('admin/projects/'+encodeURIComponent(read(entityId,project.id)),new URLSearchParams({fields:projectFields})));
  if (current.id!==project.id) throw invalid();
  return current;
}

type Window=z.infer<typeof windowShape>;
type Ordered={row:unknown;id?:string;key?:number;time?:number};

async function orderedPage(session:YouTrackSession,query:string,saved:Window|null,changes:boolean) {
  const order=(row:unknown):Ordered=>{
    const parsed=ordered.safeParse(row).data;
    if (!parsed) return {row};
    const time=changes?parsed.updated??parsed.created:parsed.created;
    return {row,id:parsed.id,time,key:changes?-time:time};
  };
  // A window that begins past the last delivered issue lost rows to removals: step back until it reaches it.
  for (let start=saved?Math.max(0,saved.skip-overlap):0;;start=Math.max(0,start-pageSize)) {
    const page=await session.client.page('issues',issueFields,start,z.unknown(),{query},Boolean(saved));
    const rows=page.rows.map(order);
    const head=rows[0]?.key;
    if (!saved || start===0 || head===undefined || head<=saved.last) return {start,rows,more:page.more};
  }
}

// Snapshots page in creation order and deltas from the most recent update; both resume after the last delivered issue,
// not at an offset, so an issue removed while paging shifts nothing past the cursor.
// Issues whose lists are read whole cost requests each, so a server that limits them interrupts the page between two issues;
// the others share their requests.
function issueGroups(rows:Ordered[]) {
  const groups:Ordered[][]=[];
  let alone=true;
  for (const row of rows) {
    const costly=needsWholeLists(row.row,nested),last=groups.at(-1);
    // A row without an order of its own is no place to resume after, so the next row joins it.
    if (last && (!alone && !costly || last.every(entry=>entry.key===undefined))) last.push(row);
    else groups.push([row]);
    alone=costly;
  }
  return groups;
}

export async function searchIssues(session:YouTrackSession,project:SourceProject,cursor:SourceCheckpoint,context:SourceRenderContext,changes:boolean) {
  const saved=cursor.page?continuation(cursor.page,project.id,changes):null;
  const shortName=saved?.shortName??(await currentProject(session.client,project)).shortName;
  const until=saved?.until??session.client.served??Date.now();
  const from=saved?saved.from:cursor.watermark===null?null:watermarkTime(cursor.watermark);
  const since=changes && from!==null && from<=until?Math.max(0,from-overlapMs):null;
  const query='project: '+shortName+' sort by: '+(changes?'updated desc':'created asc');
  const {start,rows,more:full}=await orderedPage(session,query,saved,changes);
  const unread=rows.filter(row=>!saved || row.key===undefined || row.key>saved.last || row.key===saved.last && !saved.seen.includes(row.id!));
  const recent=since===null?unread:unread.filter(row=>row.time===undefined || row.time>=since);
  const more=full && (since===null || rows.every(row=>row.time===undefined || row.time>=since));
  const groups=issueGroups(recent);
  const rendered=await renderWithinBudget(groups,1,part=>renderIssues(session,part.flat().map(row=>row.row),project,context));
  const cut=rendered.consumed<groups.length;
  const passed=cut?rows.slice(0,rows.indexOf(groups[rendered.consumed-1]!.at(-1)!)+1):rows;
  const keyed=passed.filter((row):row is Ordered & {key:number;id:string}=>row.key!==undefined);
  const last=keyed.at(-1);
  const next=more || cut?JSON.stringify({skip:start+passed.length,from,until,project:project.id,shortName,changes,last:last?.key??saved?.last??0,
    seen:last?keyed.filter(row=>row.key===last.key).map(row=>row.id).slice(-pageSize):saved?.seen??[]}):null;
  return {items:rendered.items,problems:rendered.problems,next,watermark:changes && next?cursor.watermark:String(until)};
}

export async function readYouTrackIssue(session:YouTrackSession,project:SourceProject,identity:SourceIssueIdentity,context:SourceRenderContext) {
  const id=read(entityId,identity.id);
  const raw=await session.client.get('issues/'+encodeURIComponent(id),new URLSearchParams({fields:issueFields}));
  if (read(basic,raw).id!==id) throw invalid();
  const row=(await renderIssues(session,[raw],project,context)).items[0];
  if (!row) throw invalid();
  return row;
}

export async function visibleIssue(client:YouTrackClient,project:SourceProject,issue:SourceIssueIdentity,fields='') {
  const id=read(entityId,issue.id);
  const raw=await client.get('issues/'+encodeURIComponent(id),new URLSearchParams({fields:'id,idReadable,project(id),visibility('+visibilityFields+')'+fields}));
  const seen=read(basic,raw);
  if (seen.id!==id || seen.project.id!==project.id || limited(seen.visibility)) throw new SourceFailure('unavailable');
  return raw;
}

export async function youtrackPeople(session:YouTrackSession,project:SourceProject,cursor:string|null) {
  const page=await searchIssues(session,project,{page:cursor,watermark:null},{projectKey:project.key},false);
  const people=new Map<string,SourcePerson>();
  for (const issue of page.items) if (issue.availability==='available')
    for (const someone of [...issue.participants??[],issue.assignee]) if (someone) people.set(someone.id,someone);
  return {items:[...people.values()],next:page.next};
}
