import {issueHierarchyLevel, type Actor, type IssueType} from '@taskcup/shared';
import {type AccessService, type Transaction} from '../../core';
import {assertHierarchyTypesIdle,lockHierarchyTypes,readHierarchyLevels} from '../../core/issue-hierarchy-configuration';
import {requireSiteFeature, siteFeatureEnabled} from '../../core/site-settings';
import {issueBatchAssigneeCandidates, type parseIssueCreation} from './extensions';
import type {CreationPlacement, IssueHierarchy} from './hierarchy';

export type BatchInput = ReturnType<typeof parseIssueCreation> & {id:string};
export const issueTypeColumns = `id,name,position,epic,subtask,hierarchy_level AS "hierarchyLevel",catalogue_id AS "catalogueId",is_default AS "isDefault"`;

// Types and assignees for a batch of imported work items; null when a row needs the single-item path.
export async function importBatchPlacements(hierarchy:IssueHierarchy,tx:Transaction,actor:Actor,projectId:string,inputs:readonly BatchInput[]) {
  const {client} = tx;
  const assigned = new Set(inputs.map(input => input.id));
  const existingIds = [...new Set(inputs.flatMap(input => input.parentId && !assigned.has(input.parentId) ? [input.parentId] : []))];
  const parents = await hierarchy.creationBatchParents(client,actor,projectId,existingIds);
  const {rows:types} = await client.query<IssueType>(
    `SELECT ${issueTypeColumns} FROM issue_types WHERE project_id=$1 AND available ORDER BY is_default DESC,position,id`,[projectId],
  );
  const catalogue = [...types,...[...parents.values()].map(parent => parent.type)]
    .flatMap(type => type.catalogueId ? [type.catalogueId] : []);
  await lockHierarchyTypes(client,catalogue);
  const levels = await readHierarchyLevels(client,catalogue);
  const defaultType = types.find(type => type.isDefault);
  const byId = new Map<string,IssueType>();
  const byLevel = new Map<number,IssueType>();
  for (const type of types) {
    if (type.catalogueId && levels.has(type.catalogueId)) type.hierarchyLevel = levels.get(type.catalogueId);
    byId.set(type.id,type);
    if (type.catalogueId && !byId.has(type.catalogueId)) byId.set(type.catalogueId,type);
    const level = issueHierarchyLevel(type);
    if (!byLevel.has(level)) byLevel.set(level,type);
  }
  const selected:IssueType[] = [];
  const usedCatalogue = new Set<string>();
  for (const input of inputs) {
    const parent = input.parentId ? parents.get(input.parentId) : undefined;
    if (input.parentId && !parent) return null;
    if (parent?.type.catalogueId) {
      usedCatalogue.add(parent.type.catalogueId);
      parent.type.hierarchyLevel = levels.get(parent.type.catalogueId);
    }
    const type = input.typeId ? byId.get(input.typeId) : parent
      ? byLevel.get(issueHierarchyLevel(parent.type)-1) : defaultType;
    if (!type || (type.subtask && parent?.securityLevelId)) return null;
    if (type.catalogueId) usedCatalogue.add(type.catalogueId);
    hierarchy.assertPlacement(projectId,type,parent ?? null);
    selected.push(type);
    parents.set(input.id,{id:input.id,type,projectId,parentId:input.parentId ?? null,securityLevelId:null} satisfies CreationPlacement);
  }
  await assertHierarchyTypesIdle(client,[...usedCatalogue]);
  if (selected.some(type => type.subtask)) await requireSiteFeature(client,'subtasks');
  return selected;
}

export async function importBatchAssignees(access:AccessService,tx:Transaction,actor:Actor,projectId:string,inputs:readonly BatchInput[]) {
  const {client} = tx;
  const unassigned = await siteFeatureEnabled(client,'unassigned',true);
  if (!unassigned && inputs.some(input => input.assigneeId === null)) return null;
  const automatic = inputs.filter(input => input.assigneeId === undefined);
  const candidates = await issueBatchAssigneeCandidates(tx,projectId,automatic.map(input => input.extensions));
  if (!candidates) return null;
  if (!unassigned && candidates.length) {
    const {rows:[project]} = await client.query<{leadId:string}>(
      'SELECT lead_id AS "leadId" FROM projects WHERE id=$1',[projectId],
    );
    for (const options of candidates) if (project?.leadId) options.add(project.leadId);
  }
  const ids = [...new Set([...inputs.flatMap(input => input.assigneeId ? [input.assigneeId] : []),
    ...candidates.flatMap(options => [...options])])];
  const assignable = await access.can(ids,'issue.assignable',{projectId},client);
  const eligible = await access.readableDraftAssignees(projectId,actor.id,[...assignable],client);
  if (!eligible) return null;
  let offset = 0;
  const resolved = inputs.map(input => input.assigneeId === undefined
    ? [...candidates[offset++]!].find(id => eligible.has(id)) ?? null : input.assigneeId);
  if (resolved.some(id => id ? !eligible.has(id) : !unassigned)) return null;
  return resolved;
}
