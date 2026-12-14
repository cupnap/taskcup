import {constantText, localeSql} from '../../core/issue-constant-text';
import type {AppLocale} from '@taskcup/shared';
import {
  issueConfigSchemeInput, type Actor, type IssueConfigProject, type IssueConfigProjectUpdate,
  type IssueConfigScheme, type IssueConfigSchemeKind, type WorkflowScheme,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError, parse, type Transaction} from '../../core';
import {assertHierarchyTypesIdle} from '../../core/issue-hierarchy-configuration';
import {assertTypeMigrationDefaults} from '../customfields';
import type {StatusPlacement} from '../issues';
import {projectWorkflowDefinition, validateWorkflowReferences, workflowTypeBindings} from '../workflow';
import {checkMigrationResources, queueMigration, type IssueMove} from './migration-plan';
import {staleVersion, unknownEntry, usedEntry} from './catalogue';

type Connection = Pick<PoolClient, 'query'>;
type Replacements = Record<string, string>;
type StatusReplacements = Record<string, Replacements>;
const conflict = () => new ApiError(409, 'ISSUE_CONFIG_INVALID_REPLACEMENT', 'Choose an available replacement of the same hierarchy level');
const required = () => new ApiError(409, 'ISSUE_CONFIG_REPLACEMENT_REQUIRED', 'Choose replacements for removed entries that are in use');

function schemeTable(kind: IssueConfigSchemeKind) {
  return kind === 'type-schemes'
    ? {catalogue: 'issue_type_catalogue', assignment: 'type_scheme_id'}
    : {catalogue: 'issue_priorities', assignment: 'priority_scheme_id'};
}
export function schemeSql(kind: IssueConfigSchemeKind, count = true, project?:string) {
  const {catalogue, assignment} = schemeTable(kind);
  const projectCount = count
    ? `, (SELECT count(*)::int FROM issue_config_projects a WHERE a.${assignment}=s.id) AS "projectCount"`
    : '';
  const typeScope = kind==='type-schemes' ? ' AND team_project_id IS NULL' : '';
  const owner = project ? ` AND owner.project_id<>${project}` : '';
  return `SELECT s.id,s.name,s.description,s.version,s.default_id AS "defaultId",s.system_default AS "systemDefault",
    CASE WHEN s.system_default THEN ARRAY(SELECT id FROM ${catalogue} WHERE retired_at IS NULL${typeScope} ORDER BY position,id)
      ELSE s.member_ids END AS "memberIds"${projectCount}
    FROM issue_config_schemes s WHERE s.kind='${kind}' AND NOT EXISTS (SELECT FROM project_team_configurations owner
      WHERE owner.${assignment}=s.id${owner})`;
}

export async function readProjectConfig(client: Connection, id: string, locale?: AppLocale): Promise<IssueConfigProject> {
  const language = localeSql(locale);
  const name = constantText('c', language);
  const statusName = language ? `localization_constant_value(s->'translations',${language},'name',s->>'name')` : "s->>'name'";
  const {rows: [result]} = await client.query<IssueConfigProject>(
    `SELECT a.project_id AS id,a.version,a.type_scheme_id AS "typeSchemeId",a.priority_scheme_id AS "prioritySchemeId",
      (SELECT jsonb_agg(to_jsonb(s) ORDER BY s."systemDefault" DESC,s.name,s.id)
        FROM (${schemeSql('type-schemes', false, '$1')}) s) AS "typeSchemes",
      (SELECT jsonb_agg(to_jsonb(s) ORDER BY s."systemDefault" DESC,s.name,s.id)
        FROM (${schemeSql('priority-schemes', false, '$1')}) s) AS "prioritySchemes",
      (SELECT jsonb_agg(jsonb_build_object('id',id,'name',${name},'level',level) ORDER BY position,id)
        FROM issue_type_catalogue c WHERE retired_at IS NULL AND (team_project_id IS NULL OR team_project_id=$1)) AS types,
      (SELECT jsonb_agg(jsonb_build_object('id',id,'name',${name}) ORDER BY position,id)
        FROM issue_priorities c WHERE retired_at IS NULL) AS priorities,
      (SELECT jsonb_agg(jsonb_build_object('id',s->'id','name',${statusName}) ORDER BY n)
           FROM jsonb_array_elements(w.live->'statuses') WITH ORDINALITY statuses(s,n)) AS "workflowStatuses",
      (SELECT jsonb_build_object('initialStatusId',f->'initialStatusId','statusIds',f->'statusIds')
           FROM jsonb_array_elements(w.live->'workflows') f
           WHERE jsonb_array_length(f->'typeIds')=0) AS "defaultWorkflow",
      (SELECT coalesce(jsonb_object_agg(t.catalogue_id,jsonb_build_object(
            'initialStatusId',f->'initialStatusId','statusIds',f->'statusIds')),'{}')
           FROM jsonb_array_elements(w.live->'workflows') f
           CROSS JOIN LATERAL jsonb_array_elements_text(f->'typeIds') assigned(id)
           JOIN issue_types t ON t.id=assigned.id::uuid AND t.project_id=a.project_id) AS "typeWorkflows"
      FROM issue_config_projects a JOIN workflow_schemes w USING(project_id) WHERE a.project_id=$1`, [id],
  );
  if (!result) throw new ApiError(404, 'NOT_FOUND', 'Project not found');
  return result;
}

type Priorities = {id: string};
type TypeBinding = {id: string; catalogue_id: string; hierarchy_level: number; available: boolean};
export async function typeBindings(client: Connection, projectId: string) {
  return (await client.query<TypeBinding>(
    'SELECT id,catalogue_id,hierarchy_level,available FROM issue_types WHERE project_id=$1', [projectId],
  )).rows;
}
export async function priorityBindings(client: Connection, projectId: string) {
  return (await client.query<Priorities>('SELECT id FROM project_issue_priorities WHERE project_id=$1', [projectId])).rows;
}

function replacementId(source: string, replacements: Replacements, available: Set<string>) {
  const destination = replacements[source];
  if (!destination) throw required();
  if (!available.has(destination)) throw conflict();
  return destination;
}

export async function planPriorityMoves(
  tx: Transaction, projectId: string, previous: Priorities[], replacements: Replacements,
): Promise<IssueMove[]> {
  const available = new Set((await priorityBindings(tx.client, projectId)).map(({id}) => id));
  const removed = previous.filter(({id}) => !available.has(id)).map(({id}) => id);
  if (!removed.length) return [];
  const {rows} = await tx.client.query<{id: string; count: number}>(
    `SELECT priority_id AS id,count(*)::int FROM issues WHERE project_id=$1 AND priority_id=ANY($2::uuid[])
      GROUP BY priority_id`, [projectId, removed],
  );
  return rows.map(({id, count}) => ({
    field: 'priorityId', projectId, from: id, to: replacementId(id, replacements, available), count,
  }));
}

type TypeUse = {id: string; status_id: string; count: number};
function typeStatusPlacements(
  workflow: WorkflowScheme, usages: TypeUse[], source: TypeBinding, destination: string, statusReplacements: StatusReplacements,
) {
  const statusById = new Map(workflow.statuses.map(status => [status.id,status]));
  const flow = workflow.workflows.find(candidate => candidate.typeIds.includes(destination))
    ?? workflow.workflows.find(candidate => candidate.typeIds.length === 0)!;
  const placements: StatusPlacement[] = [];
  for (const {status_id: fromId} of usages) {
    if (flow.statusIds.includes(fromId)) continue;
    const toId = statusReplacements[source.catalogue_id]?.[fromId] ?? flow.initialStatusId;
    if (!flow.statusIds.includes(toId))
      throw new ApiError(409, 'ISSUE_CONFIG_INVALID_REPLACEMENT', 'Choose a status in the replacement workflow');
    const done = statusById.get(toId)?.category === 'done';
    placements.push({typeId: source.id, fromId, toId, done, leavesDone: !done && statusById.get(fromId)?.category === 'done'});
  }
  return placements;
}

export async function protectTypeContexts(client: Connection, typeIds: string[]) {
  if (typeIds.length && (await client.query(
    `SELECT 1 FROM customfield_definitions WHERE type_ids && $1::uuid[]
     UNION ALL SELECT 1 FROM customfield_contexts WHERE type_ids && $1::uuid[]
     LIMIT 1`, [typeIds],
  )).rowCount)
    throw new ApiError(409, 'ISSUE_CONFIG_CONTEXT_IN_USE', 'Remove the issue type from custom field contexts first');
}

export async function planTypeMoves(
  tx: Transaction, projectId: string, previous: TypeBinding[], replacements: Replacements, statusReplacements: StatusReplacements = {},
): Promise<IssueMove[]> {
  const {client} = tx;
  if ((await client.query(
    'SELECT 1 FROM workflow_schemes WHERE project_id=$1 AND shared_migration_id IS NOT NULL', [projectId],
  )).rowCount) throw new ApiError(409, 'WORKFLOW_MIGRATING', 'A shared workflow migration is in progress');
  await client.query('SELECT issue_config_apply_types($1)', [projectId]);
  const enabled = (await typeBindings(client, projectId)).filter(type => type.available);
  const byCatalogue = new Map(enabled.map(type => [type.catalogue_id,type]));
  const available = new Set(byCatalogue.keys());
  const removed = previous.filter(type => type.available && !available.has(type.catalogue_id));
  const {rows: [shared]} = await client.query<{live: WorkflowScheme; statuses: Record<string, string>}>(
    `SELECT shared.live,local.shared_status_ids AS statuses FROM workflow_schemes local
     JOIN shared_workflow_schemes shared ON shared.id=local.shared_scheme_id
     WHERE local.project_id=$1 FOR UPDATE OF local`, [projectId],
  );
  if (shared) {
    const projected = projectWorkflowDefinition(shared.live, await workflowTypeBindings(client, projectId), shared.statuses);
    await validateWorkflowReferences(client, projectId, projected, true);
    await client.query(
      'UPDATE workflow_schemes SET live=$2,version=version+1 WHERE project_id=$1 AND live IS DISTINCT FROM $2',
      [projectId, projected],
    );
  }
  if (!removed.length) return [];
  const removedById = new Map(removed.map(type => [type.id,type]));
  const ids = [...removedById.keys()];
  await protectTypeContexts(client, ids);
  const {rows: [workflow]} = await client.query<{live: WorkflowScheme; draft: WorkflowScheme | null}>(
    'SELECT live,draft FROM workflow_schemes WHERE project_id=$1 FOR UPDATE', [projectId],
  );
  if (!workflow) throw new ApiError(409, 'CONFLICT', 'The project workflow is missing');
  const {rows: usages} = await client.query<TypeUse>(
    `SELECT type_id AS id,status_id,count(*)::int FROM issues WHERE project_id=$1 AND type_id=ANY($2::uuid[])
      GROUP BY type_id,status_id`, [projectId, ids],
  );
  const {rows: mail} = await client.query<{id: string}>(
    'SELECT DISTINCT issue_type_id AS id FROM mail_inbox_handlers WHERE project_id=$1 AND issue_type_id=ANY($2::uuid[])',
    [projectId, ids],
  );
  const moves: Extract<IssueMove, {field: 'typeId'}>[] = [...new Set([...usages,...mail].map(({id}) => id))].map(id => {
    const source = removedById.get(id)!;
    const target = byCatalogue.get(replacementId(source.catalogue_id, replacements, available))!;
    if (target.hierarchy_level !== source.hierarchy_level) throw conflict();
    const own = usages.filter(use => use.id === id);
    const fromWorkflow = workflow.live.workflows.find(flow => flow.typeIds.includes(id))
      ?? workflow.live.workflows.find(flow => flow.typeIds.length === 0)!;
    return {field: 'typeId', projectId, from: id, to: target.id,
      fromWorkflowId: fromWorkflow.id,
      count: own.reduce((sum, use) => sum + use.count, 0),
      statuses: typeStatusPlacements(workflow.live, own, source, target.id, statusReplacements)};
  });
  const projectedTypes = new Map(enabled.map(type => [type.id,type.catalogue_id]));
  await assertHierarchyTypesIdle(client, [
    ...removed.map(type => type.catalogue_id), ...moves.map(move => projectedTypes.get(move.to)!),
  ]);
  for (const move of moves)
    if (move.count) await assertTypeMigrationDefaults(client, projectId, move.from, move.to);
  if (mail.length) await client.query(
    `UPDATE mail_inbox_handlers h SET issue_type_id=m."to",
       lease_id=NULL,lease_until=NULL,next_poll_at=clock_timestamp()
     FROM jsonb_to_recordset($2::jsonb) m("from" uuid,"to" uuid)
     WHERE h.project_id=$1 AND h.issue_type_id=m."from"`, [projectId, JSON.stringify(moves)],
  );
  const prune = (scheme: WorkflowScheme) => ({
    ...scheme,
    workflows: scheme.workflows.flatMap(flow => {
      if (!flow.typeIds.length) return [flow];
      const typeIds = flow.typeIds.filter(id => !removedById.has(id));
      return typeIds.length ? [{...flow, typeIds}] : [];
    }),
  });
  await client.query(
    `UPDATE workflow_schemes SET live=$2,draft=$3,version=version+1
     WHERE project_id=$1 AND (live IS DISTINCT FROM $2 OR draft IS DISTINCT FROM $3)`,
    [projectId, prune(workflow.live), workflow.draft && prune(workflow.draft)],
  );
  return moves.filter(move => move.count);
}

export async function assignSchemes(tx: Transaction, actor: Actor, projectId: string, input: IssueConfigProjectUpdate) {
  const {client} = tx;
  const previous = await readProjectConfig(client, projectId);
  const {typeSchemeId, prioritySchemeId, version} = input;
  if (version !== undefined && version !== previous.version) staleVersion();
  if (!previous.typeSchemes.some(scheme => scheme.id === typeSchemeId)
    || !previous.prioritySchemes.some(scheme => scheme.id === prioritySchemeId)) throw unknownEntry();
  await checkMigrationResources(client, {projects: [projectId]});
  const changesTypes = typeSchemeId !== previous.typeSchemeId;
  if (changesTypes) await client.query(
    'SELECT issue_config_lock_hierarchy_types($1,$2)', [projectId,typeSchemeId],
  );
  const types = changesTypes ? await typeBindings(client, projectId) : null;
  const priorities = prioritySchemeId !== previous.prioritySchemeId ? await priorityBindings(client, projectId) : null;
  if (!types && !priorities) return previous;
  if ((await client.query('SELECT 1 FROM project_team_configurations WHERE project_id=$1',[projectId])).rowCount)
    throw new ApiError(409,'CONFLICT','Projects with project-local configuration use their own issue settings');
  await client.query(`UPDATE issue_config_projects SET type_scheme_id=$2,priority_scheme_id=$3,version=version+1 WHERE project_id=$1`,
    [projectId,typeSchemeId,prioritySchemeId]);
  const moves: IssueMove[] = [];
  if (types) moves.push(...await planTypeMoves(tx, projectId, types, input.typeReplacements, input.statusReplacements));
  if (priorities) moves.push(...await planPriorityMoves(tx, projectId, priorities, input.priorityReplacements));
  const migrationId = await queueMigration(tx, actor.id, moves, {type: 'issue-config.project.changed', payload: {
    actorId: actor.id, projectId, typeSchemeId, prioritySchemeId,
  }});
  return {...await readProjectConfig(client, projectId, actor.language), migrationId};
}

export async function saveScheme(
  tx: Transaction, actor: Actor, kind: IssueConfigSchemeKind, body: unknown, id?: string, version?: number,
) {
  const {client} = tx;
  const input = parse(issueConfigSchemeInput, body);
  if (!input.memberIds.includes(input.defaultId))
    throw new ApiError(400, 'INVALID_INPUT', 'The default must belong to its scheme');
  const {catalogue, assignment} = schemeTable(kind);
  const choices = await client.query<{id: string; subtask: boolean}>(
    `SELECT id,${kind === 'type-schemes' ? "level='subtask'" : 'false'} AS subtask FROM ${catalogue}
     WHERE id=ANY($1::uuid[]) AND retired_at IS NULL${kind==='type-schemes' ? ' AND team_project_id IS NULL' : ''}`, [input.memberIds],
  );
  if (choices.rows.length !== input.memberIds.length) throw unknownEntry();
  if (choices.rows.find(choice => choice.id === input.defaultId)?.subtask)
    throw new ApiError(400, 'INVALID_INPUT', 'A subtask cannot be the default issue type');
  if (id) {
    const {rows: [previous]} = await client.query<IssueConfigScheme>(schemeSql(kind) + ' AND s.id=$1', [id]);
    if (!previous) throw unknownEntry();
    if (previous.version !== version) staleVersion();
    if (previous.systemDefault) throw usedEntry();
  }
  const {rows: projects} = id ? await client.query<{id: string; typeSchemeId: string; prioritySchemeId: string}>(
    `SELECT project_id AS id,type_scheme_id AS "typeSchemeId",priority_scheme_id AS "prioritySchemeId"
     FROM issue_config_projects WHERE ${assignment}=$1 ORDER BY project_id`, [id],
  ) : {rows: []};
  await checkMigrationResources(client, {projects: projects.map(project => project.id), values: id ? [id] : []});
  const prior = new Map<string, Priorities[]>();
  if (kind === 'priority-schemes')
    for (const project of projects) prior.set(project.id, await priorityBindings(client, project.id));
  const values = [input.name,input.description,input.memberIds,input.defaultId,kind,id ?? null];
  const {rows: [saved]} = await client.query<{id: string}>(id
    ? `UPDATE issue_config_schemes SET name=$1,description=$2,member_ids=$3,default_id=$4,version=version+1
       WHERE kind=$5 AND id=$6 RETURNING id`
    : `INSERT INTO issue_config_schemes(name,description,member_ids,default_id,kind,id)
       VALUES($1,$2,$3,$4,$5,coalesce($6,gen_random_uuid())) RETURNING id`, values);
  const moves: IssueMove[] = [];
  for (const project of projects) {
    if (kind === 'type-schemes') moves.push(...await planTypeMoves(tx, project.id,
      await typeBindings(client, project.id), input.replacements, input.statusReplacements));
    else moves.push(...await planPriorityMoves(tx, project.id, prior.get(project.id)!, input.replacements));
    await client.query('UPDATE issue_config_projects SET version=version+1 WHERE project_id=$1', [project.id]);
  }
  const migrationId = await queueMigration(tx, actor.id, moves, {type: 'issue-config.catalogue.changed', payload: {
    actorId: actor.id, configurationId: saved!.id, kind, operation: id ? 'updated' : 'created',
    projectIds: projects.map(project => project.id),
  }}, [saved!.id]);
  const entry = (await client.query<IssueConfigScheme>(schemeSql(kind) + ' AND s.id=$1', [saved!.id])).rows[0]!;
  return {...entry, migrationId};
}

export async function removeScheme(client: PoolClient, kind: IssueConfigSchemeKind, id: string, version?: number) {
  const {rows: [current]} = await client.query<IssueConfigScheme>(schemeSql(kind) + ' AND s.id=$1', [id]);
  if (!current) throw unknownEntry();
  if (version !== undefined && current.version !== version) staleVersion();
  if (current.systemDefault || current.projectCount) throw usedEntry();
  await client.query('DELETE FROM issue_config_schemes WHERE id=$1', [id]);
}
