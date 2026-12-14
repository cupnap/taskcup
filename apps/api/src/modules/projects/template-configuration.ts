import type {PoolClient} from 'pg';
import {actions, actionRules, type Project, type WorkflowScheme} from '@taskcup/shared';
import {ApiError} from '../../core';
import {selection, portableWorkflow, type TemplateSnapshot} from './template-snapshot';

export type SharedSource = {
  id:string; type:NonNullable<Project['type']>; management:NonNullable<Project['management']>;
  workflow:WorkflowScheme; sharedSchemeId:string|null; draft:WorkflowScheme|null;
};
const missingConfiguration = () => new ApiError(409,'CONFLICT','Project template configuration is unavailable');

export async function installTypeDefinitions(client:PoolClient, id:string, configuration:TemplateSnapshot | undefined,
  types:string[], team:boolean) {
  const map = new Map<string,string>();
  if (!team) return map;
  if (configuration?.localTypes.length) {
    const {rows} = await client.query<{before:string;after:string}>(`WITH source AS MATERIALIZED (
      SELECT c.*,gen_random_uuid() AS target FROM jsonb_to_recordset($2::jsonb)
      AS c(id uuid,name text,description text,icon text,position integer,level text,"hierarchyOverride" smallint)
    ), created AS (
      INSERT INTO issue_type_catalogue(id,name,description,icon,position,level,hierarchy_override,team_project_id)
      SELECT target,name,description,icon,position,level,"hierarchyOverride",$1 FROM source RETURNING id
    ) SELECT s.id AS before,s.target AS after FROM source s JOIN created c ON c.id=s.target`,[id,JSON.stringify(configuration.localTypes)]);
    for (const {before,after} of rows) map.set(before,after);
  }
  const {rows} = await client.query<{before:string;after:string}>(`WITH source AS MATERIALIZED (
    SELECT c.*,gen_random_uuid() AS target FROM issue_type_catalogue c WHERE c.id=ANY($2::uuid[]) AND c.team_project_id IS NULL
    AND c.retired_at IS NULL
  ), created AS (
    INSERT INTO issue_type_catalogue(id,name,description,icon,position,level,hierarchy_override,team_project_id)
    SELECT target,name,description,icon,position,level,hierarchy_override,$1 FROM source RETURNING id
  ) SELECT s.id AS before,s.target AS after FROM source s JOIN created c ON c.id=s.target`,[id,types.filter(typeId=>!map.has(typeId))]);
  for (const {before,after} of rows) map.set(before,after);
  if (types.some(typeId=>!map.has(typeId))) throw missingConfiguration();
  return map;
}

export async function installIssueSchemes(client:PoolClient, projectId:string, typeIds:string[], defaultTypeId:string,
  priorityIds:string[], defaultPriorityId:string) {
  const {rows:[available]} = await client.query<{types:number; priorities:number}>(`SELECT
    (SELECT count(*)::int FROM issue_type_catalogue WHERE id=ANY($1::uuid[]) AND retired_at IS NULL
      AND (team_project_id IS NULL OR team_project_id=$3)) AS types,
    (SELECT count(*)::int FROM issue_priorities WHERE id=ANY($2::uuid[]) AND retired_at IS NULL) AS priorities`,
    [typeIds,priorityIds,projectId]);
  if (available?.types!==typeIds.length || available.priorities!==priorityIds.length || !typeIds.includes(defaultTypeId) ||
    !priorityIds.includes(defaultPriorityId)) throw missingConfiguration();
  const {rows} = await client.query<{id:string;kind:string}>(`INSERT INTO issue_config_schemes(kind,name,member_ids,default_id)
    VALUES('type-schemes','Taskcup · ' || $1::text,$2,$3),('priority-schemes','Taskcup · ' || $1::text,$4,$5) RETURNING id,kind`,
    [projectId,typeIds,defaultTypeId,priorityIds,defaultPriorityId]);
  const type = rows.find(row=>row.kind==='type-schemes')!.id;
  const priority = rows.find(row=>row.kind==='priority-schemes')!.id;
  await client.query('UPDATE issue_config_projects SET type_scheme_id=$2,priority_scheme_id=$3 WHERE project_id=$1',[projectId,type,priority]);
  await client.query('SELECT issue_config_apply_types($1)',[projectId]);
  return {type,priority};
}

export async function isolateTeamSchemes(client:PoolClient, projectId:string, schemes:{type:string;priority:string}) {
  const {rows:[permission]} = await client.query<{id:string}>(`INSERT INTO permission_schemes(name)
    VALUES('Taskcup · ' || $1::uuid::text) RETURNING id`,[projectId]);
  const defaults = actions.flatMap(action=> {
    const rule = actionRules[action];
    if (rule.scope!=='project' || rule.configurable===false || rule.extensionRule) return [];
    const principals = new Set(rule.roles?.map(role=>'role:'+role));
    if (action==='issue.comment') principals.add('role:viewer');
    if (rule.sysadmin) principals.add('sysadmin');
    return [{action,principals:[...principals]}];
  });
  await client.query(`INSERT INTO permission_rules(scheme_id,action,principals)
    SELECT $1,rule.action,rule.principals FROM jsonb_to_recordset($2::jsonb) rule(action text,principals text[])`,
    [permission!.id,JSON.stringify(defaults)]);
  const {rows:[notification]} = await client.query<{id:string}>(`INSERT INTO notification_schemes(name,rules)
    SELECT 'Taskcup · ' || p.id::text,n.rules FROM projects p JOIN notification_schemes n ON n.id=p.notification_scheme_id
    WHERE p.id=$1 RETURNING id`,[projectId]);
  await client.query('UPDATE projects SET permission_scheme_id=$2,notification_scheme_id=$3 WHERE id=$1',
    [projectId,permission!.id,notification!.id]);
  await client.query(`INSERT INTO project_team_configurations(project_id,permission_scheme_id,type_scheme_id,priority_scheme_id,notification_scheme_id)
    VALUES($1,$2,$3,$4,$5)`,[projectId,permission!.id,schemes.type,schemes.priority,notification!.id]);
}

export async function shareConfiguration(client:PoolClient, target:string, source:SharedSource) {
  const {id} = source;
  await client.query(`UPDATE projects p SET permission_scheme_id=s.permission_scheme_id,notification_scheme_id=s.notification_scheme_id
    FROM projects s WHERE p.id=$1 AND s.id=$2`,[target,id]);
  await client.query(`UPDATE issue_config_projects p SET type_scheme_id=s.type_scheme_id,priority_scheme_id=s.priority_scheme_id
    FROM issue_config_projects s WHERE p.project_id=$1 AND s.project_id=$2`,[target,id]);
  await client.query('SELECT issue_config_apply_types($1)',[target]);
  await client.query(`INSERT INTO customfield_project_schemes(project_id,scheme_id)
    SELECT $1,scheme_id FROM customfield_project_schemes WHERE project_id=$2`,[target,id]);
  await client.query(`INSERT INTO project_screen_schemes(project_id,scheme_id,version)
    SELECT $1,scheme_id,1 FROM project_screen_schemes WHERE project_id=$2`,[target,id]);
  await client.query(`INSERT INTO project_issue_security_schemes(project_id,scheme_id)
    SELECT $1,scheme_id FROM project_issue_security_schemes WHERE project_id=$2`,[target,id]);
  await client.query(`INSERT INTO permission_levels(project_id,name,principals,scheme_level_id)
    SELECT $1,l.name,l.principals,l.id FROM project_issue_security_schemes a JOIN issue_security_scheme_levels l ON l.scheme_id=a.scheme_id
    WHERE a.project_id=$1`,[target]);
  const {rows:[board]} = await client.query<TemplateSnapshot['board']>(
    'SELECT name,kind,stock_name AS "stockName" FROM boards WHERE project_id=$1 ORDER BY id LIMIT 1',[id]);
  const {rows:[linked]} = await client.query<{id:string;live:WorkflowScheme;migrationId:string|null}>(`SELECT s.id,s.live,s.migration_id AS "migrationId"
    FROM workflow_schemes w JOIN shared_workflow_schemes s ON s.id=w.shared_scheme_id WHERE w.project_id=$1`,[id]);
  if (linked?.migrationId) throw new ApiError(409,'WORKFLOW_MIGRATING','A shared workflow migration is in progress');
  if (linked) return {id:linked.id, workflow:linked.live, board};
  if (source.draft) throw new ApiError(409,'CONFLICT','Publish or discard the source workflow draft before sharing its configuration');
  const workflow = await portableWorkflow(client,id,source.workflow);
  const {rows:[shared]} = await client.query<{id:string}>(`INSERT INTO shared_workflow_schemes(name,live)
    VALUES('Taskcup · ' || $1::uuid::text,$2) RETURNING id`,[id,workflow]);
  const statuses = Object.fromEntries(workflow.statuses.map(({id})=>[id,id]));
  await client.query('UPDATE workflow_schemes SET shared_scheme_id=$2,shared_status_ids=$3,version=version+1 WHERE project_id=$1',
    [id,shared!.id,statuses]);
  return {id:shared!.id,workflow,board};
}

export async function configuredIssueSelection(client:PoolClient, projectId:string, template:TemplateSnapshot|undefined,
  keys:readonly string[]|undefined, defaultKey:string|undefined) {
  if (template) return template;
  const initial = await selection(client,projectId);
  if (!keys || !defaultKey) return initial;
  const {rows} = await client.query<{id:string;key:string}>(`SELECT c.id,l.key FROM issue_type_catalogue c
    JOIN localization_stock_constants l ON l.kind='type' AND l.canonical_name=c.name
    WHERE l.key=ANY($1::text[]) AND c.retired_at IS NULL AND c.team_project_id IS NULL`,[keys]);
  const ids = new Map(rows.map(row=>[row.key,row.id]));
  const defaultTypeId = ids.get(defaultKey);
  if (!defaultTypeId || rows.length!==keys.length) throw missingConfiguration();
  return {...initial,typeIds:keys.map(key=>ids.get(key)!),defaultTypeId};
}
