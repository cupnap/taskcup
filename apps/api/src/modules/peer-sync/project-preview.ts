import type {Actor,ProjectSyncMapping,ProjectSyncPreview} from '@taskcup/shared';
import {idSchema} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import {ApiError} from '../../core';
import {constantText} from '../../core/issue-constant-text';
import type {ProjectSource,SourceProject,SourceValue,SourcePerson,SourceIssueIdentity} from './project-source';
import {SourceFailure} from './project-source';
import {withDefinitions} from './project-environment-definitions';
import type {SourceEnvironment,SourceField} from './project-environment';
import {lossProblems} from './project-reports';
import {previewFields,type FieldChoices} from './project-field-preview';
import {previewIssueDetails,previewWarnings} from './project-preview-counts';
import {PreviewSample,type PreviewedIssue} from './project-preview-sample';
import {sameAddress,selectablePeople,type SavedChoices} from './project-people';

type Group=Exclude<keyof ProjectSyncMapping,'fields'|'columns'|'externalPeople'>;
type FieldPreview={choices:FieldChoices;kindFor:(field:SourceField)=>string};

export async function mappingTargets(client:PoolClient,access:AccessService,actor:Actor,projectId:string) {
  const {rows}=await client.query<SourceValue & {kind:Group;email?:string;nativeName?:string;aliases?:string[];level?:'standard'|'subtask'|'epic';category?:'todo'|'in_progress'|'done'}>(`
    SELECT 'types' AS kind,t.catalogue_id::text AS id,${constantText('t',"'en'",'name','c')} AS name,NULL AS email,t.name AS "nativeName",c.level,NULL AS category,
      localization_constant_aliases('type',t.name,c.translations) AS aliases
    FROM issue_types t JOIN issue_type_catalogue c ON c.id=t.catalogue_id WHERE t.project_id=$1 AND t.available
    UNION ALL SELECT 'statuses',s.name,${constantText('s',"'en'")},NULL,s.name,NULL,s.category,NULL FROM issue_statuses s WHERE s.project_id=$1 AND NOT retiring
    UNION ALL SELECT 'priorities',p.id::text,${constantText('p',"'en'")},NULL,p.name,NULL,NULL,NULL FROM issue_priorities p
    JOIN project_issue_priorities v ON v.id=p.id WHERE v.project_id=$1 ORDER BY kind,name,id`,[projectId]);
  const people=await selectablePeople(client,access,actor,projectId);
  return [...rows,...people.map(person=>({...person,kind:'people' as const}))];
}

export async function previewProject(source:ProjectSource,project:SourceProject,local:Awaited<ReturnType<typeof mappingTargets>>,
  keyOccupied:boolean,fieldPreview?:FieldPreview,attachmentLimit=Number.MAX_SAFE_INTEGER,
  saved?:SavedChoices):Promise<ProjectSyncPreview> {
  const groups=['types','statuses','priorities','people'] as const;
  const remote={types:new Map<string,SourceValue>(),statuses:new Map<string,SourceValue>(),priorities:new Map<string,SourceValue>(),
    people:new Map<string,SourcePerson>()};
  const problems=new Map<string,number>(),seen=new Set<string>();
  const note=(reason:string,count=1)=>problems.set(reason,(problems.get(reason)??0)+count);
  const counts={issues:0,comments:0,worklogs:0,attachments:0,people:0};
  const sample=new PreviewSample(source);
  // False: the issue is gone or hidden by now.
  const countDetails=async(issue:PreviewedIssue)=>{
    try {
      const details=await previewIssueDetails(source,project,issue,attachmentLimit);
      counts.comments+=details.counts.comments;
      counts.worklogs+=details.counts.worklogs;
      counts.attachments+=details.counts.attachments;
      for (const [id,person] of details.people) remote.people.set(id,person);
      for (const [reason,count] of details.problems) note(reason,count);
      return true;
    } catch (error) {
      if (!(error instanceof SourceFailure) || error.reason!=='unavailable') throw error;
      note('unavailable');
      return false;
    }
  };
  let environment=await source.environment?.(project);
  if (environment) sample.started=true;
  if (environment?.incomplete) note('unread-source',environment.incomplete.length);
  for (const type of environment?.types??[]) remote.types.set(type.id,type);
  for (const status of environment?.statuses??[]) remote.statuses.set(status.id,status);
  const used=new Map<string,number>(),sprints=new Set(environment?.sprints?.map(s=>s.id));
  let history=0,accessConfirmationRequired=false;
  let cursor:string|null=null,watermark:string|null=null;
  do {
    const page=await sample.list(()=>source.issues(project,{page:cursor,watermark},
      {projectKey:project.key,environment,previewDetails:true,listOnly:sample.spares}));
    if (!page) break;
    if (environment) environment=withDefinitions(environment,page.definitions);
    for (const problem of page.problems??[]) note(problem.reason);
    const readable=[];
    for (const issue of page.items) {
      if (seen.has(issue.id)) continue;
      seen.add(issue.id);
      if (issue.availability!=='available') {
        if (issue.securityUnknown) accessConfirmationRequired=true;
        note(issue.securityUnknown?'unknown-access':issue.availability);
        continue;
      }
      if (!sample.postpone(issue) && !await countDetails(issue)) continue;
      counts.issues++;
      readable.push(issue);
      const filled=new Set(Object.entries(issue.environment?.fields??{})
        .filter(([,value])=>value!==null && value!=='' && (!Array.isArray(value)||value.length)).map(([id])=>id));
      for (const field of environment?.fields??[]) {
        if (field.service==='rank' && issue.environment?.rank || field.service==='sprint' && issue.environment?.sprints?.length ||
          field.service==='assignees' && issue.environment?.otherAssignees?.length)
          filled.add(field.id);
      }
      for (const id of filled) used.set(id,(used.get(id)??0)+1);
      for (const sprint of issue.environment?.sprints??[]) sprints.add(sprint);
      for (const person of issue.participants??[]) remote.people.set(person.id,person);
      if (issue.privateValues?.length) note('private-field');
      if (issue.incompleteFields?.length) note('unmapped');
      for (const {reason} of lossProblems(issue)) note(reason);
      if (issue.environment?.unlinked?.length) note('unlinked-project');
      previewWarnings(issue.description.warnings,note);
      if (!remote.types.has(issue.type.id)) remote.types.set(issue.type.id,issue.type);
      remote.statuses.set(issue.status.id,issue.status);
      if (issue.priority) remote.priorities.set(issue.priority.id,issue.priority);
      for (const person of [issue.author,issue.assignee]) if (person) remote.people.set(person.id,person);
    }
    if (source.history && readable.length) history+=await countHistory(source,project,readable,environment??{},remote.people);
    if (page.next!==null && cursor===page.next) throw new SourceFailure('invalid-response');
    cursor=page.next;
    watermark=page.watermark;
  } while (cursor!==null);
  cursor=null;
  if (!source.capabilities.issueParticipants) do {
    const page=await sample.attempt(()=>source.people(project,cursor),'details');
    if (!page) break;
    for (const person of page.items) remote.people.set(person.id,person);
    if (page.next!==null && cursor===page.next) throw new SourceFailure('invalid-response');
    cursor=page.next;
  } while (cursor!==null);
  await sample.details(async issue=>{
    if (!await countDetails(issue)) counts.issues--;
  });
  if (sample.partial) note('preview-limit');
  counts.people=remote.people.size;
  for (const person of saved?.people??[]) if (!remote.people.has(person.id)) remote.people.set(person.id,person);
  for (const priority of saved?.priorities??[]) if (!remote.priorities.has(priority.id)) remote.priorities.set(priority.id,priority);
  for (const kind of ['fields','versions','components','sprints'] as const) {
    if (environment?.[kind]) Object.assign(counts,{[kind]:environment[kind].length});
  }
  const result:ProjectSyncPreview={project:{id:project.id,key:project.key,name:project.name},counts,keyOccupied,problems:Array.from(problems,([reason,count])=>({reason,count})),
    options:{types:[],statuses:[],priorities:[],people:[]},targets:{types:[],statuses:[],priorities:[],people:[]}};
  if (sample.partial) result.partial=sample.partial;
  const accessUnmarked=!project.confirmedUnrestricted && await source.accessUnmarked?.(project);
  if (accessUnmarked) result.accessUnmarked=true;
  if (accessConfirmationRequired || accessUnmarked) result.accessConfirmationRequired=true;
  if (environment?.statuses || environment?.types) result.createClassifications=true;
  if (environment?.fields) {
    const choices=fieldPreview?.choices??{targets:[],global:false,project:false,existing:{}};
    result.fields=previewFields(environment.fields,used,choices,fieldPreview?.kindFor??(f=>f.kind));
    // A column chosen for a single value says nothing more as a field. An assignee column can name several people.
    const moved=new Set(environment.columns?.filter(column=>column.role!=='assignee').map(column=>column.selected));
    for (const field of result.fields) if (moved.has(field.id) && !field.suggested) field.suggested='skip';
    result.fieldTargets=choices.targets.map(({id,name})=>({id,name}));
  }
  if (environment?.columns) result.columns=environment.columns;
  if (source.history) result.counts.history=history;
  if (environment?.sprints || sprints.size) result.counts.sprints=sprints.size;
  for (const group of groups) {
    const targets=local.filter(v=>v.kind===group);
    result.targets[group]=targets.map(({id,name})=>({id,name}));
    for (const item of remote[group].values()) {
      const status=group==='statuses'?environment?.statuses?.find(s=>s.id===item.id):undefined;
      const type=group==='types'?environment?.types?.find(t=>t.id===item.id):undefined;
      const sourceNames=[item.name.toLowerCase(),type?.untranslatedName?.toLowerCase()];
      const names=targets.filter(t=>{
        if (group==='people') return 'email' in t && sameAddress(t.email,remote.people.get(item.id)?.email);
        if (type && 'aliases' in t && t.aliases) return t.aliases.some(name=>name && sourceNames.includes(name.toLowerCase()));
        return sourceNames.includes(t.name.toLowerCase());
      });
      const match=names.filter(t=>(!status || !('category' in t) || !t.category || t.category.replace('_','-')===status.category) &&
        (!type?.level || !('level' in t) || !t.level || t.level===type.level));
      result.options[group].push({id:item.id,name:item.name,suggested:match.length===1?match[0]!.id:null,
        ...names.length>0 && !match.length && {requiresMapping:true}});
    }
  }
  return result;
}

export function validateMapping(mapping:ProjectSyncMapping,targets:Awaited<ReturnType<typeof mappingTargets>>) {
  for (const group of ['types','statuses','priorities','people'] as const) {
    const valid=new Set(targets.filter(v=>v.kind===group).map(v=>v.id));
    if (Object.values(mapping[group]).some(v=>!valid.has(v) || group==='people' && !idSchema.safeParse(v).success))
      throw new ApiError(400,'INVALID_INPUT','Choose a current mapping target');
  }
}

async function countHistory(source:ProjectSource,project:SourceProject,issues:SourceIssueIdentity[],env:SourceEnvironment,people:Map<string,SourcePerson>) {
  const ids=new Set(issues.map(i=>i.id));
  let cursor:string|null=null;
  const counts=new Map<string,{issue:string;field:string;author:SourcePerson|null;count:number}>();
  do {
    const page=await source.history!(project,issues,cursor,env);
    for (const entry of page.items) if (ids.has(entry.issueId)) for (const {field} of entry.changes) {
      const key=JSON.stringify([entry.issueId,field,entry.author?.id]);
      const row=counts.get(key);
      if (row) row.count++;
      else counts.set(key,{issue:entry.issueId,field,author:entry.author,count:1});
    }
    if (page.next!==null && page.next===cursor) throw new SourceFailure('invalid-cursor');
    cursor=page.next;
    if (cursor===null) {
      let total=0;
      for (const row of counts.values()) {
        if (page.visibleFields && !page.visibleFields[row.issue]?.includes(row.field)) continue;
        total+=row.count;
        if (row.author) people.set(row.author.id,row.author);
      }
      return total;
    }
  } while (cursor!==null);
  return 0;
}
