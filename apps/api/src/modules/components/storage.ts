import type {Actor, IssueComponent} from '@taskcup/shared';
import {AccessService, ApiError, type Transaction} from '../../core';
import type {IssueConnection} from '../issues';

export const missingComponent = () => new ApiError(404, 'NOT_FOUND', 'Component not found');
export const archivedComponent = () => new ApiError(409, 'CONFLICT', 'Archived components are read-only');

async function lockIssueComponents(client:IssueConnection,projectId:string,ids:readonly string[]) {
  const {rows} = await client.query<IssueComponent>(
    `SELECT id,name,archived FROM (
      SELECT id,name,archived FROM project_components
      WHERE project_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE
    ) locked ORDER BY lower(name),id`, [projectId, ids],
  );
  if (rows.length !== ids.length) throw missingComponent();
  return rows;
}

async function requireWritableComponents(client:IssueConnection,ids:readonly string[]) {
  if (ids.length && (await client.query(
    "SELECT 1 FROM component_transfers WHERE state<>'completed' AND source_id=ANY($1::uuid[]) LIMIT 1", [ids],
  )).rowCount) throw new ApiError(409, 'CONFLICT', 'A component transfer is in progress');
}

export async function setNewIssueComponents(client:IssueConnection,projectId:string,
  values:readonly {id:string;value:readonly string[]|undefined}[]) {
  const ids = [...new Set(values.flatMap(({value}) => value ?? []))];
  if (!ids.length) return;
  const components = await lockIssueComponents(client,projectId,ids);
  await requireWritableComponents(client,ids);
  if (components.some(component => component.archived)) throw archivedComponent();
  const links = values.flatMap(({id,value}) => value?.map(componentId => ({id,componentId})) ?? []);
  await client.query(
    `INSERT INTO issue_components(project_id,issue_id,component_id) SELECT $1,id,"componentId"
     FROM jsonb_to_recordset($2::jsonb) AS link(id uuid,"componentId" uuid) ON CONFLICT DO NOTHING`,
    [projectId,JSON.stringify(links)],
  );
}

export function restoreIssueComponentsFrom(tx:Transaction,source:string,values:readonly unknown[]) {
  return tx.client.query(`INSERT INTO issue_components(project_id,issue_id,component_id) ${source}`,[...values]);
}

export async function activeComponentOptions(client: IssueConnection, projectId: string, id?: string) {
  const {rows} = await client.query<{id: string; name: string}>(
    `SELECT id,name FROM project_components WHERE project_id=$1 AND NOT archived
      AND NOT EXISTS (SELECT 1 FROM component_transfers t WHERE t.source_id=project_components.id AND t.state<>'completed')
      AND ($2::uuid IS NULL OR id=$2) ORDER BY lower(name),id`, [projectId, id ?? null],
  );
  return rows;
}

export async function issueComponents(client: IssueConnection, issueIds: readonly string[]) {
  const {rows} = await client.query<IssueComponent & {issueId: string}>(
    `SELECT ic.issue_id AS "issueId",c.id,c.name,c.archived
      FROM issue_components ic JOIN project_components c ON c.id=ic.component_id
      WHERE ic.issue_id=ANY($1::uuid[]) ORDER BY ic.issue_id,lower(c.name),c.id`, [issueIds],
  );
  const result = new Map<string, IssueComponent[]>();
  for (const {issueId, ...component} of rows) {
    const components = result.get(issueId);
    if (components) components.push(component);
    else result.set(issueId, [component]);
  }
  return result;
}

export async function setIssueComponents(
  client: IssueConnection, issue: {id: string; projectId: string}, ids: readonly string[],
) {
  const before = (await issueComponents(client, [issue.id])).get(issue.id) ?? [];
  const after = await lockIssueComponents(client,issue.projectId,ids);
  const previousIds = new Set(before.map(row => row.id));
  const nextIds = new Set(ids);
  const added = ids.filter(id => !previousIds.has(id));
  await requireWritableComponents(client,added);
  if (after.some(row => row.archived && !previousIds.has(row.id)) || before.some(row => row.archived && !nextIds.has(row.id)))
    throw archivedComponent();
  if (before.length === after.length && after.every(row => previousIds.has(row.id))) return;
  await client.query('DELETE FROM issue_components WHERE issue_id=$1 AND NOT component_id=ANY($2::uuid[])', [issue.id, ids]);
  await client.query(
    `INSERT INTO issue_components(project_id,issue_id,component_id) SELECT $1,$2,id
      FROM unnest($3::uuid[]) AS component(id) ON CONFLICT DO NOTHING`, [issue.projectId, issue.id, ids],
  );
  return [{field: 'components', before: before.map(row => row.name), after: after.map(row => row.name)}];
}

export async function componentAssigneeCandidates(tx: Transaction, projectId: string, ids: readonly string[]) {
  return (await componentBatchAssigneeCandidates(tx,projectId,[ids]))[0]!;
}

export async function componentBatchAssigneeCandidates(tx:Transaction,projectId:string,groups:readonly (readonly string[]|undefined)[]) {
  const {rows: [project]} = await tx.client.query<{leadId: string; toLead: boolean}>(
    'SELECT lead_id AS "leadId",component_default_to_lead AS "toLead" FROM projects WHERE id=$1', [projectId],
  );
  const projectDefault = project?.toLead ? project.leadId : null;
  const ids = [...new Set(groups.flatMap(group => group?.map(id => id.toLowerCase()) ?? []))];
  if (!ids.length) return groups.map(() => projectDefault ? [projectDefault] : []);
  const {rows} = await tx.client.query<{id:string;defaultAssignee: string; leadId: string | null; archived: boolean}>(
    `SELECT id,default_assignee AS "defaultAssignee",lead_id AS "leadId",archived FROM (
        SELECT id,default_assignee,lead_id,archived,name FROM project_components
        WHERE project_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE
      ) locked
      ORDER BY CASE default_assignee WHEN 'componentLead' THEN 1 WHEN 'projectLead' THEN 2
        WHEN 'unassigned' THEN 3 ELSE 4 END,lower(name) COLLATE "C",id`, [projectId, ids],
  );
  if (rows.length !== ids.length) throw missingComponent();
  if (rows.some(row => row.archived)) throw archivedComponent();
  const ordered = new Map(rows.map((row,index) => [row.id,{...row,index}]));
  return groups.map(group => {
    if (!group?.length) return projectDefault ? [projectDefault] : [];
    const candidates = new Set<string>();
    for (const row of group.map(id => ordered.get(id.toLowerCase())!).sort((a,b) => a.index-b.index)) {
      if (row.defaultAssignee === 'unassigned') break;
      const id = row.defaultAssignee === 'componentLead' ? row.leadId
        : row.defaultAssignee === 'projectLead' ? project?.leadId : projectDefault;
      if (id) candidates.add(id);
    }
    return [...candidates];
  });
}

export async function activeComponentActor(client: IssueConnection, id: string): Promise<Actor | null> {
  const {rows: [user]} = await client.query<{sysadmin: boolean}>('SELECT sysadmin FROM users WHERE id=$1 AND active', [id]);
  return user ? {...user, id, sessionId: ''} : null;
}

export async function validateComponentLead(
  client: IssueConnection, access: AccessService, projectId: string, id: string,
) {
  const lead = await activeComponentActor(client, id);
  if (!lead || !await access.can(lead, 'project.view', {projectId}, client))
    throw new ApiError(404, 'NOT_FOUND', 'Component lead not found in project');
}

// Mail holds the handler row before checking its component. A transfer's
// final batch follows the same order when replacing the handler default.
export async function currentComponentDefault(client: IssueConnection, projectId: string, id: string) {
  await client.query('SELECT id FROM project_components WHERE project_id=$1 AND id=$2 FOR SHARE', [projectId, id]);
  const {rows: [transfer]} = await client.query<{target_id: string | null}>(
    "SELECT target_id FROM component_transfers WHERE project_id=$1 AND source_id=$2 AND state<>'completed'",
    [projectId, id],
  );
  return transfer ? transfer.target_id : id;
}

// Historic assignments include archived components from the same project.
export async function syncComponentAssignments(tx:Transaction,projectId:string,assignments:{id:string;ids:string[]}[]) {
  if (!assignments.length) return;
  const ids=[...new Set(assignments.flatMap(row=>row.ids))];
  await lockIssueComponents(tx.client,projectId,ids);
  await requireWritableComponents(tx.client,ids);
  const values=[projectId,JSON.stringify(assignments)];
  const pending='jsonb_to_recordset($2::jsonb) d(id uuid,ids uuid[])';
  await tx.client.query(`DELETE FROM issue_components m USING ${pending} WHERE m.project_id=$1 AND m.issue_id=d.id
    AND NOT m.component_id=ANY(d.ids)`,values);
  await tx.client.query(`INSERT INTO issue_components(project_id,issue_id,component_id)
    SELECT $1,id,unnest(ids) FROM ${pending} ON CONFLICT DO NOTHING`,values);
}
