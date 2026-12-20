import {idSchema, maxApprovalPeople, type WorkflowApprovalStep, type WorkflowScheme} from '@taskcup/shared';
import {ApiError, type AccessService} from '../../core';
import {trackPermissionGroups} from '../../core/permission-reads';
import type {IssueConnection} from '../issues';
import {approvalReadBatchSize, approvalReaders} from './approval-readers';
import type {ApprovalIssue} from './approval-storage';

const userFields = ['user', 'users'] as const;
const groupFields = ['group', 'groups'] as const;
const sourceFields = [...userFields, ...groupFields];
const customExclusions = (step: WorkflowApprovalStep) =>
  (step.exclude ?? []).filter(field => field !== 'authorId' && field !== 'assigneeId');
export const approvalLimitError = (status: 400 | 409) =>
  new ApiError(status, 'APPROVAL_TOO_MANY_PEOPLE', `An approval round can have at most ${maxApprovalPeople} approvers`);

export function approvalFieldIds(step: WorkflowApprovalStep) {
  return [...customExclusions(step), ...(step.source?.kind === 'field' ? [step.source.fieldId] : [])];
}

export async function validateApprovalSources(client: IssueConnection, scheme: WorkflowScheme, shared = false) {
  const steps = scheme.workflows.flatMap(flow => flow.approvals ?? []);
  if (steps.some(step => step.source && step.approverIds.length))
    throw new ApiError(400, 'WORKFLOW_APPROVAL_SOURCE', 'Choose one approver source');
  const ids = [...new Set(steps.flatMap(approvalFieldIds))];
  if (ids.length) {
    const {rows} = await client.query<{id: string; kind: string}>(`SELECT id,kind FROM customfield_definitions
      WHERE id=ANY($1::uuid[]) AND (NOT $2 OR owner_project_id IS NULL) ORDER BY id FOR SHARE`, [ids,shared]);
    const fields = new Map(rows.map(row => [row.id, row.kind]));
    for (const step of steps) {
      const {source} = step;
      if (source?.kind === 'field' && !sourceFields.some(kind => kind === fields.get(source.fieldId)))
        throw new ApiError(400, 'WORKFLOW_APPROVAL_SOURCE', 'Choose a user or group picker for the approver source');
      if (customExclusions(step).some(id => !userFields.some(kind => kind === fields.get(id))))
        throw new ApiError(400, 'WORKFLOW_APPROVAL_SOURCE', 'Choose user picker fields for approver exclusions');
    }
  }
  const groups = [...new Set(steps.flatMap(step => step.source?.kind === 'groups' ? step.source.groupIds : []))];
  if (groups.length && (await client.query('SELECT id FROM permission_groups WHERE id=ANY($1::uuid[])', [groups])).rowCount !== groups.length)
    throw new ApiError(400, 'WORKFLOW_APPROVAL_SOURCE', 'Choose existing groups for the approver source');
}

export async function validateProjectApprovalCapacity(client: IssueConnection, project: {id: string; access: AccessService},
  scheme: WorkflowScheme) {
  const sets = new Map(scheme.workflows.flatMap(flow => (flow.approvals ?? []).flatMap(step =>
    step.source?.kind === 'groups' ? [[approvalGroupKey(step.source.groupIds),step.source.groupIds] as const] : [])));
  const prefixes = await approvalGroupRosters(client,[...sets.values()]);
  // A shared template has no project audience until it is attached.
  // Issue-specific grants and exclusions are evaluated when a round is opened.
  for (const [key,groups] of sets) {
    let page = prefixes.get(key)!;
    if (page.length <= maxApprovalPeople) continue;
    let count = 0;
    while (page.length) {
      count += (await project.access.projectWideIssueParticipants(project.id,page,'workflow.approval.vote',client)).length;
      if (count > maxApprovalPeople) throw approvalLimitError(400);
      page = await approvalGroupWindow(client,groups,[],approvalReadBatchSize,page.at(-1)!);
    }
  }
}
type PickedField = {id: string; kind: string; value: unknown};
function pickedIds(value: unknown) {
  const items = Array.isArray(value) ? value : [value];
  return items.filter((item): item is string => typeof item === 'string' && idSchema.safeParse(item).success);
}

type ApprovalSelection = {issue: ApprovalIssue; step: WorkflowApprovalStep};
// Unknown: nobody vouches for a field of the step. Only an administrator can name the approvers.
type SelectedPeople = {exclusions: Set<string>; source?: PickedField; unknown: boolean};

async function readSelections(client: IssueConnection, entries: ApprovalSelection[], includeSource: boolean) {
  const targets = entries.flatMap(({issue, step}) => {
    const fields = includeSource ? approvalFieldIds(step) : customExclusions(step);
    const readsCoreFields = step.exclude?.some(field => field === 'authorId' || field === 'assigneeId');
    return fields.length || readsCoreFields ? [{id: issue.id, projectId: issue.projectId, fields}] : [];
  });
  const result = new Map<string, SelectedPeople>();
  if (!targets.length) return result;
  const {rows} = await client.query<{id: string; authorId: string; assigneeId: string | null; fields: PickedField[]; unknown: boolean}>(`
    SELECT i.id,i.author_id AS "authorId",i.assignee_id AS "assigneeId",
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',d.id,'kind',d.kind,'value',v.value))
        FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id
        WHERE v.issue_id=i.id AND d.id=ANY(target.fields) AND customfield_configured(d,i.project_id,i.type_id)), '[]') AS fields,
      EXISTS (SELECT FROM customfield_definitions d WHERE d.id=ANY(target.fields)
        AND customfield_configured(d,i.project_id,i.type_id) AND NOT customfield_value_known(d.id,i.id,i.project_id)) AS unknown
    FROM jsonb_to_recordset($1::jsonb) target(id uuid,"projectId" uuid,fields uuid[])
    CROSS JOIN LATERAL (
      SELECT id,project_id,type_id,author_id,assignee_id FROM issues WHERE id=target.id AND project_id=target."projectId" LIMIT 1
    ) i`, [JSON.stringify(targets)]);
  const selections = new Map(rows.map(row => [row.id, row]));
  for (const {issue, step} of entries) {
    const selected = selections.get(issue.id);
    if (!selected) continue;
    const exclusions = new Set<string>();
    const byId = new Map(selected.fields.map(field => [field.id, field]));
    for (const field of step.exclude ?? []) {
      if (field === 'authorId') exclusions.add(selected.authorId);
      else if (field === 'assigneeId') {
        if (selected.assigneeId) exclusions.add(selected.assigneeId);
      } else {
        const picked = byId.get(field);
        if (picked && userFields.some(kind => kind === picked.kind))
          for (const id of pickedIds(picked.value)) exclusions.add(id);
      }
    }
    const source = includeSource && step.source?.kind === 'field' ? byId.get(step.source.fieldId) : undefined;
    result.set(issue.id, {exclusions, source, unknown: selected.unknown});
  }
  return result;
}

async function selectedPeople(client: IssueConnection, issue: ApprovalIssue, step: WorkflowApprovalStep, includeSource: boolean): Promise<SelectedPeople> {
  return (await readSelections(client, [{issue, step}], includeSource)).get(issue.id) ?? {exclusions: new Set<string>(), unknown: false};
}

export async function approvalExclusionsBatch(client: IssueConnection, entries: ApprovalSelection[]) {
  return readSelections(client, entries, false);
}

export async function approvalGroupMembersByGroup(client: IssueConnection, groupIds: string[], userIds?: string[]) {
  const memberships = new Map<string, Set<string>>();
  if (!groupIds.length || userIds?.length === 0) return memberships;
  trackPermissionGroups(client, groupIds);
  const {rows} = await client.query<{group_id: string; user_id: string}>(`
    SELECT group_id,user_id FROM permission_effective_group_members WHERE group_id=ANY($1::uuid[])
    ${userIds ? 'AND user_id=ANY($2::uuid[])' : ''}`, userIds ? [groupIds,userIds] : [groupIds]);
  for (const {group_id, user_id} of rows) {
    const group = memberships.get(group_id) ?? new Set<string>();
    group.add(user_id);
    memberships.set(group_id, group);
  }
  return memberships;
}

export function approvalExclusions(client: IssueConnection, issue: ApprovalIssue, step: WorkflowApprovalStep) {
  return selectedPeople(client, issue, step, false);
}

function sourceGroups(step: WorkflowApprovalStep, source?: PickedField) {
  if (step.source?.kind === 'groups') return step.source.groupIds;
  return source && groupFields.some(kind => kind === source.kind) ? [...new Set(pickedIds(source.value))] : [];
}

export async function approvalSourceGroups(client: IssueConnection, issue: ApprovalIssue, step: WorkflowApprovalStep) {
  if (step.source?.kind !== 'field' && !customExclusions(step).length) return sourceGroups(step);
  const {source,unknown} = await selectedPeople(client,issue,step,true);
  return unknown ? [] : sourceGroups(step,source);
}

// Nobody vouches for the field that chooses or leaves out the approvers of the issue.
export const approvalPeopleUnknown = async (client: IssueConnection, issue: ApprovalIssue, step: WorkflowApprovalStep) =>
  (await selectedPeople(client, issue, step, true)).unknown;

export async function approvalGroupMembers(client: IssueConnection, groupIds: string[], ids?: string[]) {
  if (!groupIds.length) return ids ?? [];
  if (ids && !ids.length) return [];
  trackPermissionGroups(client, groupIds);
  const {rows} = await client.query<{id: string}>(`
    SELECT DISTINCT user_id AS id FROM permission_effective_group_members WHERE group_id=ANY($1::uuid[])
    ${ids ? 'AND user_id=ANY($2::uuid[])' : ''} ORDER BY user_id`, ids ? [groupIds,ids] : [groupIds]);
  return rows.map(row => row.id);
}

export async function approvalGroupWindow(client: IssueConnection, groups: string[], excluded: readonly string[],
  limit: number, after?: string | null) {
  trackPermissionGroups(client, groups);
  const {rows} = await client.query<{id: string}>(`
    SELECT DISTINCT member.user_id AS id FROM unnest($1::uuid[]) source(id)
    CROSS JOIN LATERAL (
      SELECT user_id FROM permission_effective_group_members
      WHERE group_id=source.id ${after ? 'AND user_id>$4' : ''}
        AND user_id<>ALL($2::uuid[]) ORDER BY user_id LIMIT $3
    ) member ORDER BY id LIMIT $3`, [groups,excluded,limit,...(after ? [after] : [])]);
  return rows.map(({id}) => id);
}

export const approvalGroupKey = (ids: string[]) => ids.slice().sort().join(',');

// Read the first page of each distinct group union. An overflow needs more
// pages only while there are fewer than 5001 eligible voters.
export async function approvalGroupRosters(client: IssueConnection, sets: string[][]) {
  const keys = new Map(sets.filter(ids => ids.length).map(ids => [approvalGroupKey(ids),ids]));
  const rosters = new Map<string,string[]>();
  if (!keys.size) return rosters;
  for (const groups of keys.values()) trackPermissionGroups(client, groups);
  const {rows} = await client.query<{key: string; people: string[]}>(`
    SELECT t.key,ARRAY(
      SELECT DISTINCT member.user_id FROM unnest(t.groups) g(id)
      CROSS JOIN LATERAL (
        SELECT user_id FROM permission_effective_group_members WHERE group_id=g.id ORDER BY user_id LIMIT $2
      ) member ORDER BY member.user_id LIMIT $2
    ) AS people FROM jsonb_to_recordset($1::jsonb) t(key text,groups uuid[])`,
  [JSON.stringify([...keys].map(([key,groups]) => ({key,groups}))),maxApprovalPeople+1]);
  for (const {key,people} of rows) rosters.set(key,people);
  return rosters;
}

export async function approvalRosterCandidates(client: IssueConnection, access: AccessService, issue: ApprovalIssue,
  step: WorkflowApprovalStep, groupIds: string[], candidates: string[] | undefined,
  manuallyExcludedGroupUsers: string[] = []) {
  const {exclusions: excluded} = await approvalExclusions(client, issue, step);
  for (const id of manuallyExcludedGroupUsers) excluded.add(id);
  const current = candidates ?? [];
  if (!groupIds.length || candidates !== undefined) {
    const userIds = (await approvalGroupMembers(client,groupIds,current)).filter(id => !excluded.has(id));
    const readers = await approvalReaders(client,access,issue.projectId,[{id:issue.id,userIds,requireVote:groupIds.length>0}]);
    return [...(readers.get(issue.id) ?? [])].sort();
  }
  const page = await approvalGroupWindow(client,groupIds,[],maxApprovalPeople+1);
  return (await approvalVotersInGroup(client,access,groupIds,page,[{issue,excluded}])).get(issue.id)!;
}

export type ApprovalCandidates = {groupIds: string[]; userIds: string[]; exceeded: boolean; checked?: true; unknown?: true};
type GroupTarget = {issue: ApprovalIssue; excluded: ReadonlySet<string>};

export async function approvalVotersInGroup(client: IssueConnection, access: AccessService, groups: string[],
  first: string[], targets: GroupTarget[], readerWindow = approvalReadBatchSize) {
  const result = new Map(targets.map(({issue}) => [issue.id,[] as string[]]));
  const pageSize = maxApprovalPeople+1;
  for (let page = first; page.length && targets.length;
    page = await approvalGroupWindow(client,groups,[],pageSize,page.at(-1)!)) {
    const readers = await approvalReaders(client,access,targets[0]!.issue.projectId,targets.map(({issue,excluded}) =>
      ({id:issue.id,userIds:excluded.size ? page.filter(id => !excluded.has(id)) : page,requireVote:true})),readerWindow);
    for (const {issue} of targets) {
      const roster = result.get(issue.id)!;
      roster.push(...[...(readers.get(issue.id) ?? [])].sort().slice(0,pageSize-roster.length));
    }
    if (page.length < pageSize) break;
    targets = targets.filter(({issue}) => result.get(issue.id)!.length < pageSize);
    if (!targets.length) break;
  }
  return result;
}

// Batch the selection and first membership page. Only groups whose raw size
// could exceed the limit need issue-specific eligibility before planning writes.
export async function approvalCandidatesBatch(client: IssueConnection, access: AccessService,
  entries: (ApprovalSelection & {manuallyExcluded?: readonly string[]})[], overflowBudget = Infinity) {
  const selections = await readSelections(client, entries, true);
  const targets = entries.map(({issue,step,manuallyExcluded}) => {
    const {exclusions,source,unknown} = selections.get(issue.id) ?? {exclusions:new Set<string>(),unknown:false};
    for (const person of manuallyExcluded ?? []) exclusions.add(person);
    return {issue,step,exclusions,source,unknown,groupIds:unknown ? [] : sourceGroups(step,source)};
  });
  const groups = await approvalGroupRosters(client,targets.map(target => target.groupIds));
  const result = new Map<string, ApprovalCandidates>();
  const overflow = new Map<string, {groupIds: string[]; first: string[]; targets: GroupTarget[]}>();
  let overflowWork = 0;
  for (const {issue,step,exclusions,source,unknown,groupIds} of targets) {
    if (unknown) {
      result.set(issue.id,{groupIds,userIds:[],exceeded:false,unknown});
      continue;
    }
    const people = groupIds.length ? groups.get(approvalGroupKey(groupIds))!
      : !step.source ? step.approverIds
      : source && userFields.some(kind => kind === source.kind) ? pickedIds(source.value) : [];
    const distinct = groupIds.length ? people : [...new Set(people)];
    if (groupIds.length && distinct.length > maxApprovalPeople) {
      if (overflowWork && overflowWork + distinct.length > overflowBudget) break;
      overflowWork += distinct.length;
      const key = approvalGroupKey(groupIds);
      const group = overflow.get(key) ?? {groupIds,first:distinct,targets:[]};
      group.targets.push({issue,excluded:exclusions});
      overflow.set(key,group);
      continue;
    }
    const userIds = exclusions.size ? distinct.filter(id => !exclusions.has(id)) : distinct;
    if (userIds.length > maxApprovalPeople) {
      const readers = await approvalReaders(client,access,issue.projectId,[{id:issue.id,userIds,requireVote:true}]);
      const voters = [...(readers.get(issue.id) ?? [])];
      result.set(issue.id,voters.length > maxApprovalPeople ? {groupIds,exceeded:true,userIds:[]} :
        {groupIds,exceeded:false,userIds:voters,checked:true});
    } else result.set(issue.id,{groupIds,exceeded:false,userIds});
  }
  for (const {groupIds,first,targets} of overflow.values())
    for (const [issueId,userIds] of await approvalVotersInGroup(client,access,groupIds,first,targets))
      result.set(issueId,userIds.length > maxApprovalPeople ? {groupIds,exceeded:true,userIds:[]} :
        {groupIds,exceeded:false,userIds,checked:true});
  return result;
}

export async function approvalCandidates(client: IssueConnection, access: AccessService, issue: ApprovalIssue,
  step: WorkflowApprovalStep, manuallyExcluded?: readonly string[]) {
  return (await approvalCandidatesBatch(client,access,[{issue,step,manuallyExcluded}])).get(issue.id)!;
}

export async function approvalGroupVotes(client: IssueConnection, roundId: string, groupIds: string[], count: number) {
  trackPermissionGroups(client, groupIds);
  const {rows: [summary]} = await client.query<{approved: boolean}>(`
    WITH votes AS (
      SELECT member.group_id,count(*) AS approved
      FROM workflow_approval_people person CROSS JOIN LATERAL permission_effective_groups(person.user_id) member
      WHERE person.round_id=$1 AND person.removed_at IS NULL AND person.decision='approve' AND member.group_id=ANY($2::uuid[])
      GROUP BY member.group_id
    )
    SELECT coalesce(bool_and(coalesce(votes.approved,0)>=$3),false) AS approved
    FROM unnest($2::uuid[]) source(group_id) LEFT JOIN votes USING(group_id)`, [roundId, groupIds, count]);
  return summary!;
}

export async function approvalGroupQuorum(client: IssueConnection, groups: string[], eligible: string[], required: number) {
  if (eligible.length < required) return false;
  if (groups.length===1) return true;
  trackPermissionGroups(client, groups);
  const {rows:[summary]} = await client.query<{ready: boolean}>(`
    SELECT NOT EXISTS (
      SELECT FROM unnest($1::uuid[]) source(id) WHERE (
        SELECT count(*) FROM (
          SELECT FROM permission_effective_group_members member
          WHERE member.group_id=source.id AND member.user_id=ANY($2::uuid[]) LIMIT $3
        ) eligible
      ) < $3
    ) AS ready`,[groups,eligible,required]);
  return summary!.ready;
}
