import {guardPermissions} from '../../core/permission-snapshot';
import {randomUUID} from 'node:crypto';
import {schedulePublishedApprovals} from './approval-publication';
import {constantText, localeSql} from '../../core/issue-constant-text';
import type {AppLocale} from '@taskcup/shared';
import {Inject, Injectable} from '@nestjs/common';
import {
  type Actor, type DomainEvent, type SharedWorkflowAssociation, type SharedWorkflowImpact, type SharedWorkflowMigration,
  type SharedWorkflowState, type SharedWorkflowSummary, type SharedWorkflowExport, type WorkflowScheme,
  workflowSchemeSchema,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, wakeWorkOnCommit, type Transaction} from '../../core';
import {assertWorkflowNotMigrating, lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName, queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {forgetUnconfirmedRules} from '../customfields';
import type {IssueConnection} from '../issues';
import {validateWorkflowNotificationEvents, validateWorkflowReferences, WorkflowPublication} from './publication';
import {bindWorkflowPluginRules} from './plugin-rules';
import {projectWorkflowPlan, validateWorkflowMoves, workflowTypeBindings, type ProjectWorkflow, type WorkflowTransfer} from './shared-projection';
import {validateWorkflowRuleReferences, workflowEdgeFields, workflowSecurityLevelIds} from './rule-references';
import {isCustomRuleField} from './rule-values';
import {workflowCustomFields} from './scheme-mapping';
import {exportWorkflow, importWorkflow} from './portable-workflow';
import {validateWorkflowScreens} from './screens';
import {validateApprovalSources, validateProjectApprovalCapacity} from './approval-sources';

const projections = `SELECT project_id AS "projectId",version,live,draft,shared_scheme_id AS "sharedSchemeId",
    shared_status_ids AS "sharedStatusIds",shared_migration_id AS "migrationId" FROM workflow_schemes`;
const schemeColumns = `s.id,s.name,s.description,s.version,s.migration_id AS "migrationId",
   (SELECT count(*)::int FROM workflow_schemes w WHERE w.shared_scheme_id=s.id) AS "projectCount"`;
const summary = 'SELECT ' + schemeColumns + ' FROM shared_workflow_schemes s';
const metadata = 'SELECT ' + schemeColumns + ',s.live,s.draft FROM shared_workflow_schemes s';
const progress = 'SELECT id,state,processed,error_code AS "errorCode" FROM shared_workflow_migrations';
const missing = () => new ApiError(404, 'NOT_FOUND', 'Workflow scheme not found');
const busy = () => new ApiError(409, 'WORKFLOW_MIGRATING', 'A shared workflow migration is in progress');
const stale = () => new ApiError(409, 'WORKFLOW_STALE', 'Reload the latest workflow scheme');
const named = () => new ApiError(409, 'CONFLICT', 'Workflow scheme name already exists');
type Metadata = {name: string; description: string};
type MoveInput = Parameters<typeof projectWorkflowPlan>[4];
type SchemeChange = Extract<DomainEvent, {type: 'workflow.shared.changed'}>;

function workflowEvent(schemeId: string, operation: SchemeChange['payload']['operation'], projectIds?: string[], version?: number): SchemeChange {
  return {type: 'workflow.shared.changed', payload: {schemeId, operation, ...(projectIds && {projectIds}), ...(version && {version})}};
}

@Injectable()
export class SharedWorkflowPublication {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(WorkflowPublication) private readonly publication: WorkflowPublication,
  ) {}

  list(page: {limit: number; cursor?: string}) {
    return queryPage<SharedWorkflowSummary>(this.db, {sql: summary}, page, byName);
  }

  async choices(locale?: AppLocale) {
    const name = constantText('c', localeSql(locale));
    return {
      types: (await this.db.pool.query<{id: string; name: string}>(
        `SELECT id,${name} AS name FROM issue_type_catalogue c WHERE retired_at IS NULL AND team_project_id IS NULL ORDER BY position,id`,
      )).rows,
      resolutions: (await this.db.pool.query<{id: string; name: string}>(
        `SELECT id,${name} AS name FROM issue_resolutions c WHERE retired_at IS NULL ORDER BY position,id`,
      )).rows,
    };
  }

  async read(id: string, client: IssueConnection = this.db.pool, lock = false) {
    const {rows: [state]} = await client.query<SharedWorkflowState>(metadata + ' WHERE s.id=$1' + (lock ? ' FOR UPDATE OF s' : ''), [id]);
    if (!state) throw missing();
    return state;
  }

  private async versioned(client: IssueConnection, id: string, version?: number) {
    const state = await this.read(id, client, true);
    if (state.migrationId) throw busy();
    if (version !== undefined && state.version !== version) throw stale();
    return state;
  }

  private async authorize(actor: Actor, client: Transaction['client'], projectId?: string) {
    await requireLiveMutationToken(client, actor, projectId);
    if (!await this.access.can(actor, 'workflow.admin', projectId ? {projectId} : {}, client, 'write'))
      throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
  }

  private async projectAccess(actor: Actor, client: Transaction['client'], projectId: string, write = false) {
    if (write) await this.access.lockProjectArchive(client, projectId);
    const {rows: [project]} = await client.query<{archived: boolean}>('SELECT archived FROM projects WHERE id=$1', [projectId]);
    if (!project) throw missing();
    if (write && project.archived) throw new ApiError(409, 'PROJECT_ARCHIVED', 'Project is archived and read-only');
    if (write) return this.authorize(actor, client, projectId);
    if (!await this.access.can(actor, 'workflow.admin', {projectId}, client, 'read'))
      throw new ApiError(404, 'NOT_FOUND', 'Project not found');
  }

  private async lockName(client: IssueConnection, name: string) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('workflow.shared.name:' || $1,0))", [name]);
  }

  private async validate(client: IssueConnection, scheme: WorkflowScheme) {
    const ids = scheme.workflows.flatMap(flow => flow.typeIds);
    if (ids.length && (await client.query(
      'SELECT id FROM issue_type_catalogue WHERE id=ANY($1::uuid[]) AND retired_at IS NULL', [ids],
    )).rowCount !== ids.length) throw new ApiError(400, 'INVALID_INPUT', 'Unknown work type in the scheme');
    const edges = scheme.workflows.flatMap(flow => flow.transitions);
    await bindWorkflowPluginRules(client,null,edges);
    await validateWorkflowScreens(client, edges);
    await validateApprovalSources(client,scheme,true);
    await validateWorkflowNotificationEvents(client, scheme);
    const resolutions = [...new Set(edges.flatMap(edge => edge.resolution ?? []))];
    if (resolutions.length && (await client.query(
      `SELECT 1 FROM unnest($1::text[]) ref WHERE NOT EXISTS (
        SELECT 1 FROM issue_resolutions r WHERE r.retired_at IS NULL
        AND (r.id::text=ref OR r.legacy_key=ref OR (ref='default' AND r.is_default))
      ) LIMIT 1`, [resolutions],
    )).rowCount) throw new ApiError(400, 'INVALID_INPUT', 'Unknown workflow resolution');
    if (edges.some(edge => edge.resolution && edge.screenFields?.includes('resolutionId')))
      throw new ApiError(400, 'INVALID_INPUT', 'Choose a resolution screen field or a resolution post-function');
    const fields = [...new Set(edges.flatMap(workflowEdgeFields))]
      .filter(isCustomRuleField);
    if (fields.length && (await client.query(
      'SELECT id FROM customfield_definitions WHERE id=ANY($1::uuid[]) AND owner_project_id IS NULL FOR SHARE', [fields],
    )).rowCount !== fields.length) throw new ApiError(400, 'WORKFLOW_FIELD_CONTEXT', 'Shared workflows require global fields');
    await validateWorkflowRuleReferences(client, scheme, null, true);
  }

  create(actor: Actor, input: Metadata & {scheme: WorkflowScheme} | SharedWorkflowExport) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      await this.lockName(client, input.name);
      await this.authorize(actor, client);
      const scheme = 'format' in input ? parse(workflowSchemeSchema, await importWorkflow(client, input)) : input.scheme;
      await this.validate(client, scheme);
      const {rows: [created]} = await client.query<{id: string}>(
        'INSERT INTO shared_workflow_schemes(name,description,live) VALUES($1,$2,$3) ON CONFLICT(name) DO NOTHING RETURNING id',
        [input.name, input.description, scheme],
      );
      if (!created) throw named();
      tx.publish(workflowEvent(created.id, 'created'));
      return this.read(created.id, client);
    });
  }

  rename(actor: Actor, id: string, input: Metadata & {version: number}) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.versioned(client, id, input.version);
      await this.lockName(client, input.name);
      await this.authorize(actor, client);
      const result = await client.query(
        `UPDATE shared_workflow_schemes SET name=$2,description=$3,version=version+1 WHERE id=$1
          AND NOT EXISTS(SELECT 1 FROM shared_workflow_schemes WHERE name=$2 AND id<>$1)`,
        [id, input.name, input.description],
      );
      if (!result.rowCount) throw named();
      tx.publish(workflowEvent(id, 'updated'));
      return this.read(id, client);
    });
  }

  remove(actor: Actor, id: string) {
    return this.db.transaction(async tx => {
      const scheme = await this.versioned(tx.client, id);
      await this.authorize(actor, tx.client);
      if (scheme.projectCount) throw new ApiError(409, 'WORKFLOW_IN_USE', 'The scheme is in use by projects');
      await tx.client.query('DELETE FROM shared_workflow_schemes WHERE id=$1', [id]);
      tx.publish(workflowEvent(id, 'deleted'));
      return {id};
    });
  }

  draft(actor: Actor, id: string, version: number, scheme: WorkflowScheme) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      await this.versioned(client, id, version);
      await this.authorize(actor, client);
      await this.validate(client, scheme);
      for (const {projectId} of await this.bound(client,id))
        await validateProjectApprovalCapacity(client,{id:projectId,access:this.access},scheme);
      await client.query('UPDATE shared_workflow_schemes SET draft=$2,version=version+1 WHERE id=$1', [id, scheme]);
      return this.read(id, client);
    });
  }

  async export(id: string) {
    const {name, description, live} = await this.read(id);
    return exportWorkflow(this.db.pool, name, description, live);
  }

  async exportProject(actor: Actor, projectId: string) {
    return this.db.transaction(async ({client}) => {
      await this.projectAccess(actor, client, projectId);
      const current = await this.project(client, projectId);
      if (current.sharedSchemeId) {
        const {name, description, live} = await this.read(current.sharedSchemeId, client);
        return exportWorkflow(client, name, description, live);
      }
      const {rows: [project]} = await client.query<{key: string}>('SELECT key FROM projects WHERE id=$1', [projectId]);
      const types = new Map((await workflowTypeBindings(client, projectId)).map(type => [type.id, type.catalogueId]));
      const live = {
        ...current.live,
        workflows: current.live.workflows.map(flow => ({
          ...flow, typeIds: flow.typeIds.map(typeId => types.get(typeId) ?? typeId),
        })),
      };
      return exportWorkflow(client, project!.key, '', live);
    });
  }

  async association(project: string): Promise<SharedWorkflowAssociation> {
    const {rows: [state]} = await this.db.pool.query<SharedWorkflowAssociation>(
      `SELECT project.management || '-managed' AS mode,p.shared_scheme_id AS "schemeId",s.name,p.shared_migration_id AS "migrationId"
       FROM workflow_schemes p JOIN projects project ON project.id=p.project_id
       LEFT JOIN shared_workflow_schemes s ON s.id=p.shared_scheme_id WHERE p.project_id=$1`,
      [project],
    );
    if (!state) throw missing();
    return state;
  }

  async migration(id: string) {
    const {rows: [state]} = await this.db.pool.query<SharedWorkflowMigration>(progress + ' WHERE id=$1', [id]);
    if (!state) throw missing();
    return state;
  }

  retry(actor: Actor, id: string) {
    return this.db.transaction(async ({client}) => {
      if (!(await client.query('SELECT 1 FROM shared_workflow_migrations WHERE id=$1 FOR UPDATE', [id])).rowCount) throw missing();
      await this.authorize(actor, client);
      const {rows: [state]} = await client.query<SharedWorkflowMigration>(
        `UPDATE shared_workflow_migrations SET state='queued',attempts=0,error_code=NULL,ready_at=now(),
           roster_budget=DEFAULT,roster_ceiling=DEFAULT
         WHERE id=$1 AND state='failed' RETURNING id,state,processed,error_code AS "errorCode"`, [id],
      );
      if (state) {
        wakeWorkOnCommit(client, 'shared_workflow_migrations');
        return state;
      }
      throw new ApiError(409, 'WORKFLOW_MIGRATION_NOT_FAILED', 'Only failed migrations can be retried');
    });
  }

  private async project(client: IssueConnection, projectId: string, lock = false) {
    const {rows: [current]} = await client.query<ProjectWorkflow>(
      projections + ' WHERE project_id=$1' + (lock ? ' FOR UPDATE' : ''), [projectId],
    );
    if (!current) throw missing();
    if (current.migrationId) throw busy();
    return current;
  }

  private async bound(client: IssueConnection, schemeId: string) {
    return (await client.query<ProjectWorkflow>(projections + ' WHERE shared_scheme_id=$1 ORDER BY project_id', [schemeId])).rows;
  }

  async impact(actor: Actor, id: string, projectId?: string) {
    return this.db.transaction(async ({client}) => {
      const state = await this.read(id, client);
      if (projectId) await this.projectAccess(actor, client, projectId);
      const projects = projectId ? [await this.project(client, projectId)] : await this.bound(client, id);
      const next = projectId ? state.live : state.draft;
      if (!next) throw new ApiError(409, 'WORKFLOW_NO_DRAFT', 'Save a draft before publishing');
      const requirements: SharedWorkflowImpact['requirements'] = [];
      for (const project of projects) {
        if (projectId && project.sharedSchemeId === id) continue;
        requirements.push(...(await projectWorkflowPlan(client, project, next, !projectId, {moves: {}, typeMoves: {}})).requirements);
      }
      return {requirements};
    });
  }

  private async apply(
    tx: Transaction, actor: Actor, current: ProjectWorkflow, next: WorkflowScheme, sameScheme: boolean, input: MoveInput,
    schemeId: string, migrationId: string,
  ): Promise<WorkflowTransfer> {
    const {client} = tx;
    const {projectId} = current;
    const plan = await projectWorkflowPlan(client, current, next, sameScheme, input);
    if (plan.requirements.length)
      throw new ApiError(409, 'WORKFLOW_MOVE_REQUIRED', 'Select replacements for occupied statuses', {
        requirements: plan.requirements,
      });
    await validateWorkflowReferences(client, projectId, plan.scheme, true);
    await validateProjectApprovalCapacity(client,{id:projectId,access:this.access},plan.scheme);
    await client.query(
      `UPDATE issue_statuses SET retiring=true,is_default=false WHERE project_id=$1 AND NOT(id=ANY($2::uuid[]))`,
      [projectId, plan.scheme.statuses.map(status => status.id)],
    );
    await this.publication.installStatuses(tx, projectId, plan.scheme);
    const {rows: [published]} = await client.query<{version: number}>(
      `UPDATE workflow_schemes SET shared_scheme_id=$2,shared_status_ids=$3, shared_migration_id=$4,
       live=$5,draft=NULL,version=version+1 WHERE project_id=$1 RETURNING version`,
      [projectId, schemeId, plan.bindings, migrationId, plan.scheme],
    );
    await forgetUnconfirmedRules(client, projectId, workflowCustomFields(plan.scheme));
    await schedulePublishedApprovals(tx, actor.id, projectId, current.live, plan.scheme, published!.version);
    return {projectId, placements: plan.placements};
  }

  private async queue(tx: Transaction, actor: Actor, id: string, schemeId: string, moves: WorkflowTransfer[], event: SchemeChange) {
    await tx.client.query(
      `INSERT INTO shared_workflow_migrations(id,scheme_id,project_ids,actor_id,moves,event)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [id, schemeId, moves.map(move => move.projectId), actor.id, JSON.stringify(moves), event],
    );
    wakeWorkOnCommit(tx.client, 'shared_workflow_migrations');
  }

  private async lockProject(client: Transaction['client'], id: string) {
    await lockProjectIssueConfiguration(client, id);
    const project = await this.project(client, id, true);
    await assertWorkflowNotMigrating(client, id);
    return project;
  }

  publish(actor: Actor, id: string, input: MoveInput & {version: number}) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const permissions = await guardPermissions(client,'snapshot');
      await lockIssueConfiguration(client);
      const state = await this.versioned(client, id, input.version);
      await this.authorize(actor, client);
      if (!state.draft) throw new ApiError(409, 'WORKFLOW_NO_DRAFT', 'Save a draft before publishing');
      await this.validate(client, state.draft);
      const overrides = Object.keys(input.typeMoves);
      const overrideTypes = overrides.length ? (await client.query<{id: string}>(
        'SELECT id FROM issue_type_catalogue WHERE id=ANY($1::uuid[]) AND retired_at IS NULL', [overrides],
      )).rows.map(type => type.id) : [];
      validateWorkflowMoves(state.live, state.draft, input, new Set(overrideTypes));
      const moves: WorkflowTransfer[] = [];
      const jobId = randomUUID();
      const projects = await this.bound(client, id);
      for (const {projectId} of projects)
        moves.push(await this.apply(tx, actor, await this.lockProject(client, projectId), state.draft, true, input, id, jobId));
      const migrationId = projects.length ? jobId : null;
      await client.query(
        'UPDATE shared_workflow_schemes SET live=draft,draft=NULL,version=version+1,migration_id=$2 WHERE id=$1', [id, migrationId],
      );
      const event = workflowEvent(id, 'published', projects.map(project => project.projectId), state.version + 1);
      if (migrationId) await this.queue(tx, actor, migrationId, id, moves, event);
      else tx.publish(event);
      await permissions.confirm();
      return {id, migrationId};
    });
  }

  attach(actor: Actor, projectId: string, input: MoveInput & {schemeId: string | null}) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const permissions = await guardPermissions(client,'snapshot');
      await lockIssueConfiguration(client);
      // Serialize scheme switches with publications before acquiring the project row.
      const previous = await this.project(client, projectId);
      const schemeIds = [...new Set([previous.sharedSchemeId, input.schemeId].flatMap(id => id ?? []))].sort();
      for (const id of schemeIds) await this.versioned(client, id);
      const current = await this.lockProject(client, projectId);
      await this.projectAccess(actor, client, projectId, true);
      if ((await client.query("SELECT 1 FROM projects WHERE id=$1 AND management='team'",[projectId])).rowCount)
        throw new ApiError(409,'CONFLICT','Projects with project-local configuration use their own workflows');
      if (previous.sharedSchemeId !== current.sharedSchemeId) throw stale();
      if (current.sharedSchemeId === input.schemeId) return {id: input.schemeId ?? projectId, projectId, migrationId: null};
      if (!input.schemeId) {
        const levels = workflowSecurityLevelIds(current.live);
        const bindings = levels.length ? (await client.query<{id: string; scheme_level_id: string}>(
          'SELECT id,scheme_level_id FROM permission_levels WHERE project_id=$1 AND scheme_level_id=ANY($2::uuid[]) AND NOT retiring',
          [projectId, levels],
        )).rows : [];
        const localLevel = new Map(bindings.map(({id, scheme_level_id}) => [scheme_level_id, id]));
        const live: WorkflowScheme = {
          ...current.live,
          workflows: current.live.workflows.map(flow => ({...flow, transitions: flow.transitions.map(edge => ({
            ...edge, ...(edge.postFunctions && {postFunctions: edge.postFunctions.flatMap(rule => {
              if (rule.kind === 'webhook') return [];
              if (rule.kind !== 'security-level' || rule.levelId === null) return [rule];
              const levelId = localLevel.get(rule.levelId);
              return levelId ? [{...rule, levelId}] : [];
            })}),
          }))})),
        };
        await client.query(
          `UPDATE workflow_schemes SET shared_scheme_id=NULL,shared_status_ids='{}',live=$2,version=version+1 WHERE project_id=$1`,
          [projectId, live],
        );
        tx.publish(workflowEvent(current.sharedSchemeId!, 'detached', [projectId], current.version + 1));
        await permissions.confirm();
        return {id: current.sharedSchemeId!, projectId, migrationId: null};
      }
      const target = await this.read(input.schemeId, client);
      const overrides = Object.keys(input.typeMoves);
      const overrideTypes = overrides.length ? (await client.query<{id: string}>(
        'SELECT id FROM issue_types WHERE project_id=$1 AND id=ANY($2::uuid[])', [projectId, overrides],
      )).rows.map(type => type.id) : [];
      validateWorkflowMoves(current.live, target.live, input, new Set(overrideTypes));
      const migrationId = randomUUID();
      const request = await this.apply(tx, actor, current, target.live, false, input, target.id, migrationId);
      await this.queue(tx, actor, migrationId, target.id, [request], workflowEvent(target.id, 'attached', [projectId], current.version + 1));
      await permissions.confirm();
      return {id: target.id, projectId, migrationId};
    });
  }
}
