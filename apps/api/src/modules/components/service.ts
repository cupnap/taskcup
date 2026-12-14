import {Inject, Injectable} from '@nestjs/common';
import type {Actor, ComponentCreate, ComponentOption, ComponentPage, ComponentPatch, ComponentProjectSettings, ProjectComponent} from '@taskcup/shared';
import {AccessService, ApiError, Database, type Transaction} from '../../core';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName, queryPage} from '../../core/pagination';
import type {IssueConnection} from '../issues';
import {activeComponentActor, archivedComponent, missingComponent, validateComponentLead} from './storage';
import {componentTransferStatus, moveMailDefaults, queueComponentTransfer, requireIdleComponents, retryComponentTransfer} from './transfer';

const fields = `c.id,c.name,c.description,c.default_assignee AS "defaultAssignee",c.archived,
  c.lead_id AS "leadId",u.name AS "leadName",
  (SELECT id FROM component_transfers WHERE source_id=c.id AND state<>'completed') AS "transferId"`;
const catalogue = `SELECT ${fields} FROM project_components c LEFT JOIN users u ON u.id=c.lead_id`;
type ComponentRow = Omit<ProjectComponent, 'issueCount' | 'leadUnassignable'>;

@Injectable()
export class Components {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  private async withIssueCounts(
    actor: Actor, projectId: string, items: ComponentRow[], client: IssueConnection = this.db.pool,
  ) {
    if (!items.length) return [];
    const visible = this.access.visibleIssueLinks(actor, projectId);
    const pageLinks = `FROM issue_components WHERE component_id=ANY($${visible.values.length + 1}::uuid[])`;
    const {rows} = await client.query<{id: string; count: number}>(
      `SELECT component_id AS id,count(*)::int AS count ${pageLinks}
        AND (${visible.predicate('issue_id', 'SELECT issue_id ' + pageLinks)})
        GROUP BY component_id`,
      [...visible.values, items.map(item => item.id)],
    );
    const counts = new Map(rows.map(({id, count}) => [id, count]));
    return items.map(item => ({...item, issueCount: counts.get(item.id) ?? 0}));
  }

  async list(actor: Actor, projectId: string, page: ComponentPage) {
    const values: unknown[] = [projectId];
    const filters = ['c.project_id=$1'];
    if (page.state !== 'all') filters.push('c.archived=$' + values.push(page.state === 'archived'));
    if (page.q) filters.push('strpos(lower(c.name),lower($' + values.push(page.q) + '))>0');
    const result = await queryPage<ComponentRow>(this.db, {sql: catalogue + ' WHERE ' + filters.join(' AND '), values}, page,
      {keys: [{column: 'name'}], id: {column: 'id'}});
    const counted = await this.withIssueCounts(actor, projectId, result.items);
    return {...result, items: await this.withLeadWarnings(projectId, counted)};
  }

  options(projectId: string, page: Omit<ComponentPage, 'state'>) {
    const values: unknown[] = [projectId];
    const search = page.q ? ' AND strpos(lower(c.name),lower($' + values.push(page.q) + '))>0' : '';
    return queryPage<ComponentOption>(this.db, {sql: `SELECT c.id,c.name FROM project_components c
      WHERE c.project_id=$1 AND NOT c.archived
      AND NOT EXISTS (SELECT 1 FROM component_transfers t WHERE t.source_id=c.id AND t.state<>'completed')${search}`,
      values}, page, byName);
  }

  private async withLeadWarnings<T extends ComponentRow>(projectId: string, items: T[], client: IssueConnection = this.db.pool) {
    const candidates = items.flatMap(component => component.defaultAssignee === 'componentLead' && component.leadId ? [component.leadId] : []);
    const allowed = await this.access.can([...new Set(candidates)], 'issue.assignable', {projectId}, client);
    return items.map(item => ({
      ...item, leadUnassignable: item.defaultAssignee === 'componentLead' && (!item.leadId || !allowed.has(item.leadId)),
    }));
  }

  private async find(projectId: string, id: string, client: IssueConnection) {
    const {rows: [component]} = await client.query<ComponentRow>(
      catalogue + ' WHERE c.project_id=$1 AND c.id=$2', [projectId, id],
    );
    if (!component) throw missingComponent();
    return component;
  }

  async get(actor: Actor, projectId: string, id: string, client: IssueConnection = this.db.pool) {
    const component = await this.find(projectId, id, client);
    const counted = await this.withIssueCounts(actor, projectId, [component], client);
    const [result] = await this.withLeadWarnings(projectId, counted, client);
    return result!;
  }

  private mutate<T>(actor: Actor, projectId: string, work: (tx: Transaction) => Promise<T>, lockProject = true) {
    return this.db.transaction(async tx => {
      await lockIssueConfiguration(tx.client);
      if (lockProject) await lockProjectIssueConfiguration(tx.client, projectId, 'write');
      await this.access.lockPermissionChanges(tx.client, 'shared');
      await this.access.requireProject(actor, 'components.manage', projectId, tx.client);
      return work(tx);
    }).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'constraint' in error && error.constraint === 'project_components_name')
        throw new ApiError(409, 'CONFLICT', 'A component already uses this name');
      throw error;
    });
  }

  private async validateDefault(client: IssueConnection, projectId: string, id: string | null) {
    const lead = id && await activeComponentActor(client, id);
    if (!lead || !await this.access.can(lead, 'issue.assignable', {projectId}, client))
      throw new ApiError(400, 'INVALID_INPUT', 'The default assignee must be assignable in this project');
  }

  private async projectLead(projectId: string, client: IssueConnection) {
    const {rows: [project]} = await client.query<{lead_id: string}>('SELECT lead_id FROM projects WHERE id=$1', [projectId]);
    return project?.lead_id ?? null;
  }

  create(actor: Actor, projectId: string, input: ComponentCreate) {
    return this.mutate(actor, projectId, async tx => {
      if (input.leadId) await validateComponentLead(tx.client, this.access, projectId, input.leadId);
      if (input.defaultAssignee === 'componentLead' && !input.leadId)
        throw new ApiError(400, 'INVALID_INPUT', 'Choose a component lead');
      if (input.defaultAssignee === 'projectLead') await this.validateDefault(tx.client, projectId, await this.projectLead(projectId, tx.client));
      const {rows: [component]} = await tx.client.query<{id: string}>(
        `INSERT INTO project_components(project_id,name,description,lead_id,default_assignee)
          VALUES($1,$2,$3,$4,$5) RETURNING id`,
        [projectId, input.name, input.description, input.leadId, input.defaultAssignee],
      );
      const id = component!.id;
      tx.publish({type: 'components.changed', payload: {actorId: actor.id, projectId, componentId: id, operation: 'created'}});
      const row = await this.find(projectId, id, tx.client);
      const [result] = await this.withLeadWarnings(projectId, [{...row, issueCount: 0}], tx.client);
      return result!;
    });
  }

  update(actor: Actor, projectId: string, id: string, input: ComponentPatch) {
    return this.mutate(actor, projectId, async tx => {
      const {client} = tx;
      await this.lockComponents(client, projectId, [id]);
      await requireIdleComponents(client, [id]);
      const current = await this.find(projectId, id, client);
      const next = {...current, ...input};
      if (input.leadId && input.leadId !== current.leadId)
        await validateComponentLead(client, this.access, projectId, input.leadId);
      if (next.defaultAssignee === 'componentLead' && !next.leadId &&
          (next.leadId !== current.leadId || next.defaultAssignee !== current.defaultAssignee))
        throw new ApiError(400, 'INVALID_INPUT', 'Choose a component lead');
      if (next.defaultAssignee === 'projectLead' && next.defaultAssignee !== current.defaultAssignee)
        await this.validateDefault(client, projectId, await this.projectLead(projectId, client));
      await client.query(
        `UPDATE project_components SET name=$3,description=$4,lead_id=$5,default_assignee=$6,archived=$7
          WHERE project_id=$1 AND id=$2`, [projectId, id, next.name, next.description, next.leadId, next.defaultAssignee, next.archived],
      );
      if (next.archived && !current.archived) await moveMailDefaults(client, projectId, id);
      const operation = current.archived === next.archived ? 'updated' : next.archived ? 'archived' : 'restored';
      tx.publish({type: 'components.changed', payload: {actorId: actor.id, projectId, componentId: id, operation}});
      return this.get(actor, projectId, id, client);
    });
  }

  private async lockComponents(client: IssueConnection, projectId: string, ids: string[]) {
    const {rows} = await client.query<{id: string; archived: boolean}>(
      'SELECT id,archived FROM project_components WHERE project_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR NO KEY UPDATE',
      [projectId, ids],
    );
    if (rows.length !== ids.length) throw missingComponent();
    return rows;
  }

  remove(actor: Actor, projectId: string, id: string, targetId?: string) {
    if (id === targetId) throw new ApiError(400, 'INVALID_INPUT', 'Choose a different component');
    return this.mutate(actor, projectId, async tx => {
      const ids = targetId ? [id, targetId] : [id];
      const components = await this.lockComponents(tx.client, projectId, ids);
      await requireIdleComponents(tx.client, ids);
      if (components.some(component => component.id === targetId && component.archived)) throw archivedComponent();
      return queueComponentTransfer(tx, actor.id, projectId, id, targetId ?? null);
    }, false);
  }

  transferStatus(projectId: string, id: string) {
    return componentTransferStatus(this.db.pool, projectId, id);
  }

  retryTransfer(actor: Actor, projectId: string, id: string) {
    return this.mutate(actor, projectId, tx => retryComponentTransfer(tx.client, projectId, id), false);
  }

  async settings(projectId: string): Promise<ComponentProjectSettings> {
    const {rows: [project]} = await this.db.pool.query<{component_default_to_lead: boolean}>(
      'SELECT component_default_to_lead FROM projects WHERE id=$1', [projectId],
    );
    if (!project) throw new ApiError(404, 'NOT_FOUND', 'Project not found');
    return {projectDefaultAssignee: project.component_default_to_lead ? 'projectLead' : 'unassigned'};
  }

  updateSettings(actor: Actor, projectId: string, input: ComponentProjectSettings) {
    return this.mutate(actor, projectId, async tx => {
      const toLead = input.projectDefaultAssignee === 'projectLead';
      if (toLead) await this.validateDefault(tx.client, projectId, await this.projectLead(projectId, tx.client));
      await tx.client.query('UPDATE projects SET component_default_to_lead=$2 WHERE id=$1', [projectId, toLead]);
      tx.publish({type: 'components.changed', payload: {actorId: actor.id, projectId, operation: 'settings'}});
      return input;
    });
  }
}
