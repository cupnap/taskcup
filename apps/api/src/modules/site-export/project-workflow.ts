import { createHash, randomUUID } from 'node:crypto';
import {
  canonicalJson, workflowCoreFields, type Actor, type SiteProjectArchive, type SiteProjectImportPreview, type WorkflowScheme,
} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { SiteProjectArchiveIssue } from '@taskcup/shared';
import { AccessService, ApiError } from '../../core';
import { resourceNotFound } from '../../core/errors';
import { rehearse } from '../../core/issue-transfer';
import { mapWorkflowFields, mapWorkflowStatuses, validatePresetApprovers, validateWorkflowReferences } from '../workflow';
import { createClosedFields, planClosedFields } from './closed-fields';

type Connection = Pick<PoolClient,'query'>;
type Conflict = SiteProjectImportPreview['conflicts'][number];
type Reference = {id:string;name:string};
type TypeReference = Reference & {level:number};
type FieldReference = Reference & {kind:string};
type Context = {
  version:number; live:WorkflowScheme; draft:WorkflowScheme|null; shared:boolean;
  source:SiteProjectArchive['source']; types:TypeReference[]; priorities:Reference[]; revision:string;
};
export type MappedIssue = SiteProjectArchiveIssue & {level:number};
const workflowFields = new Set<string>(workflowCoreFields);

export const projectTransferConflict = () => new ApiError(409,'SITE_PROJECT_IMPORT_CONFLICT','Resolve the import conflicts and try again');

export async function requireProjectImportCoverage(client:Connection, access:AccessService, actor:Actor, projectId:string) {
  // Use grants for admission. The import plan reports an active workspace as a conflict.
  const coverage = access.completeIssueCoverage(actor,{includeStagedProjects:true});
  const hasCoverage = await client.query(
    `SELECT FROM (${coverage.sql}) visible WHERE id=$${coverage.values.length+1}`,[...coverage.values,projectId],
  );
  if (!hasCoverage.rowCount) throw new ApiError(403,'FORBIDDEN','Import requires visibility into all work items in the destination');
}

export function projectTransferHash(value:unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export async function projectTransferContext(client:Connection, projectId:string):Promise<Context> {
  const {rows:[target]} = await client.query<Pick<Context,'version'|'live'|'draft'|'shared'> & SiteProjectArchive['source']>(
    `SELECT p.key,p.name,w.version,w.live,w.draft,
      w.shared_scheme_id IS NOT NULL OR w.shared_migration_id IS NOT NULL AS shared
     FROM workflow_schemes w JOIN projects p ON p.id=w.project_id WHERE w.project_id=$1`,[projectId],
  );
  if (!target) throw resourceNotFound();
  const {rows:types} = await client.query<TypeReference>(
    'SELECT id,name,hierarchy_level AS level FROM issue_types WHERE project_id=$1 AND available ORDER BY id',[projectId],
  );
  const {rows:priorities} = await client.query<Reference>(
    'SELECT id,name FROM project_issue_priorities WHERE project_id=$1 ORDER BY id',[projectId],
  );
  const {key,name,...workflow} = target;
  const state = {...workflow,source:{key,name},types,priorities};
  return {...state,revision:projectTransferHash(state)};
}

function flowDependencies(workflow:WorkflowScheme, closed:readonly Reference[] = []) {
  const edges = workflow.workflows.flatMap(flow=>flow.transitions);
  return {
    screens:[...new Set(edges.flatMap(edge=>edge.screenId ?? []))],
    fields:[...new Set(edges.flatMap(edge=>[...(edge.requiredFields ?? []),...(edge.screenFields ?? [])]))]
      .filter(field=>!workflowFields.has(field) && !closed.some(({id})=>id===field)),
    resolutions:[...new Set(edges.flatMap(edge=>edge.resolution ?? []))],
  };
}

export async function exportWorkflowReferences(client:Connection, workflow:WorkflowScheme, closed?:readonly Reference[]) {
  const refs = flowDependencies(workflow,closed);
  return {
    screens:refs.screens.length ? (await client.query<Reference>(
      'SELECT id,name FROM issue_screens WHERE id=ANY($1::uuid[]) ORDER BY id',[refs.screens],
    )).rows : [],
    fields:refs.fields.length ? (await client.query<FieldReference>(
      'SELECT id,name,kind FROM customfield_definitions WHERE id=ANY($1::uuid[]) ORDER BY id',[refs.fields],
    )).rows : [],
    resolutions:refs.resolutions.length ? (await client.query<Reference>(
      'SELECT id,name FROM issue_resolutions WHERE id::text=ANY($1::text[]) AND retired_at IS NULL ORDER BY id',[refs.resolutions],
    )).rows : [],
  };
}

function mapReferences<T extends Reference>(source:T[], target:T[], code:Conflict['code'], conflicts:Conflict[],
  compare:(item:T)=>string = item=>item.name) {
  const matches = new Map<string,T[]>();
  for (const item of target) {
    const key = compare(item);
    matches.set(key,[...(matches.get(key) ?? []),item]);
  }
  const mapped = new Map<string,T>();
  const used = new Set<string>();
  for (const input of source) {
    const possible = matches.get(compare(input)) ?? [];
    const result = possible.find(item=>item.id===input.id) ?? (possible.length===1 ? possible[0] : undefined);
    if (!result || used.has(result.id)) conflicts.push({code,reference:input.name});
    else {
      used.add(result.id);
      mapped.set(input.id,result);
    }
  }
  return mapped;
}

export async function planProjectTransfer(client:PoolClient, access:AccessService, projectId:string, revision:string, archive:SiteProjectArchive) {
  const target = await projectTransferContext(client,projectId);
  const conflicts: Conflict[] = [];
  if (target.revision!==revision) conflicts.push({code:'TARGET_STALE',reference:null});
  if (target.draft) conflicts.push({code:'TARGET_DRAFT',reference:null});
  if (target.shared) conflicts.push({code:'TARGET_SHARED_WORKFLOW',reference:null});
  const {rows:[use]} = await client.query<{occupied:boolean;running:boolean}>(
    `SELECT EXISTS(SELECT FROM issues WHERE project_id=$1) AS occupied,
      (EXISTS(SELECT FROM site_export_project_imports WHERE project_id=$1 AND state IN ('queued','running'))
        OR EXISTS(SELECT FROM site_export_project_import_workspace WHERE project_id=$1)) AS running`,[projectId],
  );
  if (use!.occupied) conflicts.push({code:'TARGET_NOT_EMPTY',reference:null});
  if (use!.running) conflicts.push({code:'IMPORT_RUNNING',reference:null});
  const types = mapReferences(archive.types,target.types,'TYPE_REFERENCE',conflicts,type=>type.name+'/'+type.level);
  const priorities = mapReferences(archive.priorities,target.priorities,'PRIORITY_REFERENCE',conflicts);
  const screens = mapReferences(archive.screens,archive.screens.length ? (await client.query<Reference>(
    'SELECT id,name FROM issue_screens WHERE name=ANY($1::text[])',[archive.screens.map(value=>value.name)],
  )).rows : [],'SCREEN_REFERENCE',conflicts);
  const fields = mapReferences(archive.fields,archive.fields.length ? (await client.query<FieldReference>(
    `SELECT id,name,kind FROM customfield_definitions
     WHERE name=ANY($1::text[]) AND (owner_project_id IS NULL OR owner_project_id=$2)`,
    [archive.fields.map(value=>value.name),projectId],
  )).rows : [],'FIELD_REFERENCE',conflicts,field=>field.name+'/'+field.kind);
  const resolutions = mapReferences(archive.resolutions,archive.resolutions.length ? (await client.query<Reference>(
    'SELECT id,name FROM issue_resolutions WHERE name=ANY($1::text[]) AND retired_at IS NULL',
    [archive.resolutions.map(value=>value.name)],
  )).rows : [],'RESOLUTION_REFERENCE',conflicts);
  const closedFields = await planClosedFields(client,projectId,archive);
  const dependencies = flowDependencies(archive.workflow,closedFields);
  const uuid = /^[a-f0-9-]{36}$/;
  for (const [code,references,ids] of [
    ['SCREEN_REFERENCE',screens,dependencies.screens],
    ['FIELD_REFERENCE',fields,dependencies.fields],
    ['RESOLUTION_REFERENCE',resolutions,dependencies.resolutions.filter(value=>uuid.test(value))],
    ['TYPE_REFERENCE',types,archive.workflow.workflows.flatMap(flow=>flow.typeIds)],
  ] as const) {
    if (ids.some(id=>!references.has(id))) conflicts.push({code,reference:null});
  }
  const statusByName = new Map(target.live.statuses.map(status=>[status.name,status.id]));
  const statuses = new Map(archive.workflow.statuses.map(status=>[status.id,{
    ...status,id:statusByName.get(status.name) ?? randomUUID(),
  }]));
  const closed = new Map(closedFields.map(({id,target})=>[id,target]));
  const workflow = mapWorkflowFields(mapWorkflowStatuses({
    ...archive.workflow,
    workflows:archive.workflow.workflows.map(flow=>({
      ...flow,id:randomUUID(),typeIds:flow.typeIds.map(id=>types.get(id)?.id ?? id),
      transitions:flow.transitions.map(edge=>({
        ...edge,
        ...(edge.screenId && {screenId:screens.get(edge.screenId)?.id ?? edge.screenId}),
        ...(edge.resolution && {resolution:resolutions.get(edge.resolution)?.id ?? edge.resolution}),
      })),
    })),
  },id=>statuses.get(id)?.id ?? id),id=>closed.get(id) ?? fields.get(id)?.id ?? id);
  const parents = new Map(archive.issues.map(issue=>[issue.number,issue.typeId]));
  const defaultFlow = archive.workflow.workflows.find(flow=>!flow.typeIds.length)!;
  const flowByType = new Map<string,Set<string>>();
  for (const flow of archive.workflow.workflows) {
    const members = new Set(flow.statusIds);
    for (const typeId of flow.typeIds) flowByType.set(typeId,members);
  }
  const defaults = new Set(defaultFlow.statusIds);
  const securityLevels = new Set(archive.securityLevels?.map(({id})=>id));
  const issues = archive.issues.flatMap((issue):MappedIssue[]=>{
    const type = types.get(issue.typeId);
    const priority = priorities.get(issue.priorityId);
    const status = statuses.get(issue.statusId);
    const parent = issue.parentNumber===null ? undefined : types.get(parents.get(issue.parentNumber) ?? '');
    const allowedStatuses = flowByType.get(issue.typeId) ?? defaults;
    const validParent = issue.parentNumber===null ? type?.level!==-1 : parent?.level===Number(type?.level)+1;
    if (!type || !priority || !status || !allowedStatuses.has(issue.statusId) || !validParent ||
      (issue.securityLevelId && !securityLevels.has(issue.securityLevelId))) {
      if (conflicts.length<100) conflicts.push({code:'ISSUE_REFERENCE',reference:String(issue.number)});
      return [];
    }
    return [{...issue,typeId:type.id,priorityId:priority.id,statusId:status.id,level:type.level}];
  }).sort((a,b)=>b.level-a.level || a.number-b.number);
  if (!conflicts.length) {
    const approvers = [...new Set(workflow.workflows.flatMap(flow=>(flow.approvals ?? []).flatMap(step=>step.approverIds)))];
    if (await validatePresetApprovers(client,access,projectId,approvers)===false) conflicts.push({code:'WORKFLOW_REFERENCE',reference:null});
    // The rules are checked against the fields the import will create.
    try {
      await rehearse(client,async()=>{
        await createClosedFields(client,projectId,closedFields);
        await validateWorkflowReferences(client,projectId,workflow);
      });
    } catch (error) {
      if (!(error instanceof ApiError) || error.getStatus()!==400) throw error;
      conflicts.push({code:'WORKFLOW_REFERENCE',reference:null});
    }
  }
  const preview:SiteProjectImportPreview = {mode:archive.mode,issueCount:archive.issues.length,revision:target.revision,conflicts};
  const mappings = [
    ...[...types].map(([from,to])=>({kind:'typeId',from,to:to.id})),
    ...[...priorities].map(([from,to])=>({kind:'priorityId',from,to:to.id})),
    ...[...statuses].map(([from,to])=>({kind:'statusId',from,to:to.id})),
  ];
  return {preview,workflow,issues,mappings,closedFields};
}
