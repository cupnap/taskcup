import {guardPermissions} from '../../core/permission-snapshot';
import {Inject, Injectable} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {
  defaultProjectName,
  workflowDraftSchema,
  workflowPublishSchema,
  workflowSchemeSchema,
  type IssueStatusCategory,
  type Actor,
  type AppLocale,
  type WorkflowScheme,
  type WorkflowState,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, type Transaction} from '../../core';
import {assertWorkflowNotMigrating, lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {forgetUnconfirmedRules} from '../customfields';
import {migrateIssueStatuses, type IssueConnection, type StatusPlacement} from '../issues';
import {readScheme, selectWorkflow} from './policy';
import {requireWorkflowRuleConfigurationGrants, validateWorkflowRuleReferences, workflowEdgeFields} from './rule-references';
import {isCustomRuleField} from './rule-values';
import {workflowCustomFields} from './scheme-mapping';
import {validateWorkflowScreens} from './screens';
import {bindWorkflowPluginRules} from './plugin-rules';
import {approvalFieldIds, validateApprovalSources, validateProjectApprovalCapacity} from './approval-sources';
import {validatePresetApprovers} from './approval-storage';
import {schedulePublishedApprovals} from './approval-publication';

function assertVersion(state: WorkflowState, version: number) {
  if (version !== state.version)
    throw new ApiError(409, 'WORKFLOW_STALE', 'Reload the latest workflow draft');
}

function statusPlacementRules(scheme: WorkflowScheme) {
  return {
    done: scheme.statuses.filter(status => status.category==='done').map(status => status.id).sort(),
    workflows: scheme.workflows.map(workflow => ({
      types: [...workflow.typeIds].sort(), statuses: [...workflow.statusIds].sort(),
    })).sort((a,b) => a.types.join(',').localeCompare(b.types.join(','))),
  };
}

export async function liveWorkflowRevision(client: IssueConnection, projectId: string) {
  const {rows: [row]} = await client.query<{revision: string}>(
    'SELECT md5(live::text) AS revision FROM workflow_schemes WHERE project_id=$1',
    [projectId],
  );
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Workflow scheme not found');
  return row.revision;
}

// A field its source closed stays in the rules it is in. They pass it over until it returns.
const usable = (type: string) => `(customfield_visible(d,$2,${type})
  OR EXISTS (SELECT FROM customfield_withdrawals w WHERE w.project_id=$2 AND w.field_id=d.id AND w.hidden))`;

export async function validateWorkflowReferences(client: IssueConnection, project: string, scheme: WorkflowScheme, projected = false) {
  const {rows: types} = await client.query<{id: string}>('SELECT id FROM issue_types WHERE project_id=$1 AND available', [
    project,
  ]);
  const typeIds = types.map((item) => item.id);
  const assigned = scheme.workflows.flatMap((flow) => flow.typeIds);
  if (assigned.some((id) => !typeIds.includes(id)))
    throw new ApiError(400, 'INVALID_INPUT', 'Unknown issue type in project workflow');
  const {rowCount} = await client.query(
    'SELECT 1 FROM issue_statuses WHERE project_id<>$1 AND id=ANY($2::uuid[]) LIMIT 1',
    [project, scheme.statuses.map((s) => s.id)],
  );
  if (rowCount) throw new ApiError(400, 'INVALID_INPUT', 'Status belongs to a different project');
  const edges = scheme.workflows.flatMap(flow => flow.transitions);
  await bindWorkflowPluginRules(client,[project],edges);
  await validateWorkflowScreens(client, edges);
  await validateApprovalSources(client,scheme);
  await validateWorkflowNotificationEvents(client, scheme);
  const resolutions = edges.filter(edge => edge.resolution);
  if (resolutions.length) {
    const {rows} = await client.query<{id: string; legacy_key: string | null; is_default: boolean}>(
      `SELECT id,legacy_key,is_default FROM issue_resolutions WHERE retired_at IS NULL
       AND (id::text=ANY($1::text[]) OR legacy_key=ANY($1::text[]) OR ('default'=ANY($1::text[]) AND is_default))`,
      [[...new Set(resolutions.map(edge => edge.resolution))]],
    );
    const references = new Map<string, string>();
    for (const {id, legacy_key: legacyKey, is_default: isDefault} of rows) {
      references.set(id, id);
      if (legacyKey) references.set(legacyKey, id);
      if (isDefault) references.set('default', 'default');
    }
    for (const edge of resolutions) {
      if (edge.screenFields?.includes('resolutionId'))
        throw new ApiError(400, 'INVALID_INPUT', 'Choose a resolution screen field or a resolution post-function');
      const resolved = references.get(edge.resolution!);
      if (!resolved) throw new ApiError(400, 'INVALID_INPUT', 'Unknown workflow resolution');
      edge.resolution = resolved;
    }
  }
  const referencesByWorkflow = scheme.workflows.map(flow => ({
    flow,
    refs: [...new Set([...flow.transitions.flatMap(workflowEdgeFields), ...(flow.approvals ?? []).flatMap(approvalFieldIds)])]
      .filter(isCustomRuleField),
  }));
  const referenced = [...new Set(referencesByWorkflow.flatMap(({refs}) => refs))];
  if (referenced.length) {
    await client.query('SELECT id FROM customfield_definitions WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE', [referenced]);
  }
  for (const {flow, refs} of referencesByWorkflow) {
    if (!refs.length) continue;
    const applicable = flow.typeIds.length ? flow.typeIds : typeIds.filter((id) => !assigned.includes(id));
    const {rowCount: matched} = await client.query(
      `SELECT id FROM customfield_definitions d WHERE id=ANY($1::uuid[])
       AND d.kind NOT IN ('readonly','hidden-switch')
       AND NOT EXISTS (
         SELECT FROM customfield_transfers j WHERE j.field_id=d.id AND j.state<>'completed'
         AND (j.delete_field OR (j.delete_context AND EXISTS (
           SELECT FROM unnest(CASE WHEN cardinality($3::uuid[])=0 THEN ARRAY[NULL::uuid] ELSE $3 END) AS t(id)
           WHERE NOT customfield_context_matches(d.project_ids,d.type_ids,$2,t.id)
             AND NOT EXISTS (
               SELECT FROM customfield_contexts c WHERE c.field_id=d.id AND c.id<>j.context_id
                 AND customfield_context_matches(c.project_ids,c.type_ids,$2,t.id)
             )
         )))
       )
       AND (cardinality($3::uuid[])>0 OR ${usable('NULL')})
       AND NOT EXISTS (SELECT FROM unnest($3::uuid[]) type_id WHERE NOT ${usable('type_id')})`,
      [refs, project, applicable],
    );
    if (matched !== refs.length)
      throw new ApiError(
        400,
        'WORKFLOW_FIELD_CONTEXT',
        'Field is unavailable for some workflow issue types',
      );
  }
  await validateWorkflowRuleReferences(client, scheme, project, projected);
}

export async function validateWorkflowNotificationEvents(client: IssueConnection, scheme: WorkflowScheme) {
  const ids = [...new Set(scheme.workflows.flatMap(flow => flow.transitions.flatMap(edge => edge.notificationEventId ?? [])))];
  if (ids.length && (await client.query('SELECT id FROM notification_custom_events WHERE id=ANY($1::uuid[])', [ids])).rowCount !== ids.length)
    throw new ApiError(400, 'INVALID_INPUT', 'Unknown workflow notification event');
}

function localizedState(state: WorkflowState, locale: AppLocale = 'en'): WorkflowState {
  function labels(scheme: WorkflowScheme): WorkflowScheme {
    return {
      statuses: scheme.statuses.map(status => {
        const name = status.translations?.[locale]?.name;
        return name && name !== status.name ? {...status, displayName: name} : status;
      }),
      workflows: scheme.workflows.map(workflow => {
        const name = defaultProjectName('workflow', locale);
        return !workflow.typeIds.length && workflow.name === defaultProjectName('workflow', 'ru') && name !== workflow.name
          ? {...workflow, displayName: name} : workflow;
      }),
    };
  }
  return {...state, live: labels(state.live), draft: state.draft && labels(state.draft)};
}

@Injectable()
export class WorkflowPublication {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}
  async state(projectId: string, language?: AppLocale) {
    return localizedState(await readScheme(this.db.pool, projectId, 'none'), language);
  }

  save(actor: Actor, projectId: string, body: unknown) {
    const {version, scheme} = parse(workflowDraftSchema, body);
    scheme.statuses = scheme.statuses.map(({displayName: _displayName, ...status}) => status);
    scheme.workflows = scheme.workflows.map(({displayName: _displayName, ...workflow}) => workflow);
    return this.db.transaction(async ({client}) => {
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client, projectId);
      await this.access.requireProject(actor, 'workflow.manage', projectId, client);
      assertVersion(await readScheme(client, projectId, 'update'), version);
      await this.assertLocal(client, projectId);
      await requireWorkflowRuleConfigurationGrants(this.access, actor, projectId, client, scheme);
      await validateWorkflowReferences(client, projectId, scheme);
      await validateProjectApprovalCapacity(client,{id:projectId,access:this.access},scheme);
      const approvers = [...new Set(scheme.workflows.flatMap(flow => (flow.approvals ?? []).flatMap(step => step.approverIds)))];
      if (approvers.length && !await validatePresetApprovers(client, this.access, projectId, approvers))
        throw new ApiError(400, 'INVALID_INPUT', 'A preset approver cannot read the project');
      await this.normalizeStatusNames(client, projectId, scheme);
      const {
        rows: [state],
      } = await client.query<WorkflowState>(
        'UPDATE workflow_schemes SET version=version+1,draft=$2 WHERE project_id=$1 RETURNING version,live,draft',
        [projectId, scheme],
      );
      return localizedState(state!, actor.language);
    });
  }

  private async normalizeStatusNames(client: IssueConnection, projectId: string, scheme: WorkflowScheme) {
    const {rows: renamed} = await client.query<{id: string; previous_name: string; name: string; translations: WorkflowScheme['statuses'][number]['translations']}>(
      `SELECT next.id,s.name AS previous_name,next.name,localization_strip_stock_names(
         coalesce(next.translations,CASE WHEN s.retired_at IS NULL THEN s.translations END,'{}'::jsonb),l.translations
       ) AS translations
       FROM jsonb_to_recordset($2::jsonb) AS next(id uuid,name text,translations jsonb)
       JOIN LATERAL (
         SELECT previous.name,previous.translations,previous.retired_at
         FROM issue_status_history_names previous WHERE previous.id=next.id AND previous.project_id=$1
         ORDER BY previous.retired_at DESC NULLS FIRST LIMIT 1
       ) s ON s.name<>next.name
       JOIN localization_stock_constants l ON l.kind='status' AND l.canonical_name=s.name`,
      [projectId, JSON.stringify(scheme.statuses)],
    );
    const inherited = new Map(renamed.map(status => [status.id, status]));
    for (const status of scheme.statuses) {
      const names = inherited.get(status.id);
      if (names) status.translations = names.translations;
    }
    for (const flow of scheme.workflows) {
      for (const edge of flow.transitions) {
        const renamed = inherited.get(edge.to);
        if (renamed && edge.from === null && edge.name === renamed.previous_name)
          edge.name = renamed.name;
      }
    }
  }

  // A caller that edits a project surface in the same transaction holds the
  // issue configuration and project configuration locks before calling this.
  async appendLocalStatus(tx: Transaction, actor: Actor, projectId: string,
    name: string, category: IssueStatusCategory) {
    const {client} = tx;
    await this.access.requireProject(actor, 'workflow.manage', projectId, client);
    await assertWorkflowNotMigrating(client, projectId);
    await this.assertLocal(client, projectId);
    const state = await readScheme(client, projectId, 'update');
    if (state.draft || state.live.workflows.length !== 1)
      throw new ApiError(409, 'BOARD_WORKFLOW_COMPLEX', 'Use workflow settings when a draft or multiple workflows exist');
    if (state.live.statuses.some(status => status.name.toLowerCase() === name.toLowerCase()))
      throw new ApiError(409, 'BOARD_STATUS_EXISTS', 'A workflow status already uses that name');
    const id = randomUUID();
    const colors = {todo: '#4d6260', in_progress: '#285674', done: '#286348'};
    const workflow = state.live.workflows[0]!;
    const next = parse(workflowSchemeSchema, {
      statuses: [...state.live.statuses, {id, name, category, color: colors[category]}],
      workflows: [{...workflow, statusIds: [...workflow.statusIds, id], transitions: [
        ...workflow.transitions,
        {from: null, to: id, name},
      ]}],
    });
    await this.installStatuses(tx, projectId, next);
    const {rows: [updated]} = await client.query<{version: number}>(
      'UPDATE workflow_schemes SET version=version+1,live=$2 WHERE project_id=$1 RETURNING version', [projectId, next],
    );
    tx.publish({type: 'workflow.published', payload: {projectId, version: updated!.version}});
  }

  async installStatuses(tx: Transaction, projectId: string, scheme: WorkflowScheme) {
    const {client} = tx;
    // is_default has a partial unique index and is always the default workflow's initial status.
    await client.query('SET CONSTRAINTS workflow_unique_status_name DEFERRED');
    await client.query('UPDATE issue_statuses SET is_default=false WHERE project_id=$1 AND is_default', [
      projectId,
    ]);
    await client.query(
      `INSERT INTO workflow_retired_statuses(id,project_id,name,translations)
       SELECT s.id,s.project_id,s.name,s.translations FROM issue_statuses s
       JOIN jsonb_to_recordset($2::jsonb) AS next(id uuid,name text) ON next.id=s.id AND next.name<>s.name
       WHERE s.project_id=$1`,
      [projectId, JSON.stringify(scheme.statuses)],
    );
    await this.normalizeStatusNames(client, projectId, scheme);
    const initial = scheme.workflows.find((w) => !w.typeIds.length)!.initialStatusId;
    const installed = await client.query(
      `INSERT INTO issue_statuses(id,project_id,name,category,position,is_default,color,translations)
       SELECT (s->>'id')::uuid,$1,s->>'name',s->>'category',status.position,(s->>'id')::uuid=$3,s->>'color',
         coalesce(s->'translations',current.translations,'{}'::jsonb)
       FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS status(s,position)
       LEFT JOIN issue_statuses current ON current.id=(s->>'id')::uuid AND current.project_id=$1
       ON CONFLICT(id) DO UPDATE SET name=excluded.name,category=excluded.category,
         position=excluded.position,is_default=excluded.is_default,color=excluded.color,translations=excluded.translations
       WHERE issue_statuses.project_id=$1`,
      [projectId, JSON.stringify(scheme.statuses), initial],
    );
    if (installed.rowCount !== scheme.statuses.length)
      throw new ApiError(409, 'CONFLICT', 'A status identifier is already in use');
  }

  async retireStatuses(client: IssueConnection, projectId: string, statusIds: string[]) {
    await client.query(
      `WITH retired AS (
         DELETE FROM issue_statuses WHERE project_id=$1 AND NOT(id=ANY($2::uuid[]))
         RETURNING id,project_id,name,translations
       ) INSERT INTO workflow_retired_statuses(id,project_id,name,translations) SELECT id,project_id,name,translations FROM retired`,
      [projectId, statusIds],
    );
  }

  private async assertLocal(client: IssueConnection, projectId: string) {
    const result = await client.query(
      'SELECT 1 FROM workflow_schemes WHERE project_id=$1 AND (shared_scheme_id IS NOT NULL OR shared_migration_id IS NOT NULL)',
      [projectId],
    );
    if (result.rowCount) throw new ApiError(409, 'WORKFLOW_SHARED', 'Edit the shared workflow scheme in system administration');
  }

  private async migrateIssues(
    tx: Transaction,
    actor: Actor,
    projectId: string,
    before: WorkflowScheme,
    scheme: WorkflowScheme,
    moves: Record<string, string>,
    typeMoves: Record<string, Record<string, string>>,
  ) {
    if (isDeepStrictEqual(statusPlacementRules(before), statusPlacementRules(scheme))) return [];
    const {rows} = await tx.client.query<{type_id: string; status_id: string}>(
      'SELECT DISTINCT type_id,status_id FROM issues WHERE project_id=$1',
      [projectId],
    );
    const oldCategories = new Map(before.statuses.map((s) => [s.id, s.category]));
    const categories = new Map(scheme.statuses.map((s) => [s.id, s.category]));
    const placements: (StatusPlacement & {workflowId: string})[] = [];
    for (const {type_id: typeId, status_id: fromId} of rows) {
      const {id: workflowId, statusIds: supported} = selectWorkflow(scheme, typeId);
      const toId = supported.includes(fromId) ? fromId : typeMoves[typeId]?.[fromId] ?? moves[fromId];
      if (!toId)
        throw new ApiError(409, 'WORKFLOW_MOVE_REQUIRED', 'Select a replacement for an occupied status', {
          statusId: fromId, typeId,
        });
      if (!supported.includes(toId))
        throw new ApiError(409, 'WORKFLOW_INVALID_MOVE', 'Replacement is unavailable for this issue type');
      const done = categories.get(toId) === 'done';
      const wasDone = oldCategories.get(fromId) === 'done';
      if (fromId !== toId || done !== wasDone)
        placements.push({workflowId, typeId, fromId, toId, done, leavesDone: wasDone && !done});
    }
    return migrateIssueStatuses(tx, projectId, actor.id, placements, undefined,
      scheme.workflows.some(flow => flow.approvals?.length));
  }

  publish(actor: Actor, projectId: string, body: unknown, options: {publishEvent?:boolean} = {}) {
    const {version, moves, typeMoves} = parse(workflowPublishSchema, body);
    return this.db.transaction(async (tx) => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client, projectId);
      const permissions = await guardPermissions(client,'snapshot');
      await this.access.requireProject(actor, 'workflow.manage', projectId, client);
      await assertWorkflowNotMigrating(client, projectId);
      const state = await readScheme(client, projectId, 'update');
      assertVersion(state, version);
      await this.assertLocal(client, projectId);
      const next = state.draft;
      if (!next) throw new ApiError(409, 'WORKFLOW_NO_DRAFT', 'Save a draft before publishing');
      await requireWorkflowRuleConfigurationGrants(this.access, actor, projectId, client, next);
      await validateWorkflowReferences(client, projectId, next);
      await validateProjectApprovalCapacity(client,{id:projectId,access:this.access},next);
      const statusIds = next.statuses.map((s) => s.id);
      const typeIds = Object.keys(typeMoves);
      if (
        typeIds.length &&
        (
          await client.query('SELECT id FROM issue_types WHERE project_id=$1 AND id=ANY($2::uuid[]) AND available', [
            projectId,
            typeIds,
          ])
        ).rowCount !== typeIds.length
      )
        throw new ApiError(409, 'WORKFLOW_INVALID_MOVE', 'Unknown issue type for replacement status');
      for (const [typeId, overrides] of Object.entries(typeMoves)) {
        const allowed = selectWorkflow(next, typeId).statusIds;
        if (Object.values(overrides).some((to) => !allowed.includes(to)))
          throw new ApiError(409, 'WORKFLOW_INVALID_MOVE', 'Replacement is unavailable for this issue type');
      }
      for (const [from, to] of [moves, ...Object.values(typeMoves)].flatMap((entries) =>
        Object.entries(entries),
      )) {
        if (!state.live.statuses.some((s) => s.id === from) || !statusIds.includes(to) || from === to)
          throw new ApiError(409, 'WORKFLOW_INVALID_MOVE', 'Unknown source or replacement status');
      }
      await this.installStatuses(tx, projectId, next);
      const moved = await this.migrateIssues(tx, actor, projectId, state.live, next, moves, typeMoves);
      await this.retireStatuses(client, projectId, statusIds);
      const {
        rows: [updated],
      } = await client.query<WorkflowState>(
        'UPDATE workflow_schemes SET version=version+1,live=$2,draft=NULL WHERE project_id=$1 RETURNING version,live,draft',
        [projectId, next],
      );
      await forgetUnconfirmedRules(client, projectId, workflowCustomFields(next));
      await schedulePublishedApprovals(tx, actor.id, projectId, state.live, next, updated!.version, moved, options.publishEvent !== false);
      await permissions.confirm();
      return localizedState(updated!, actor.language);
    });
  }
}
