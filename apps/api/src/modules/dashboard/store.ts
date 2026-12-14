import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { systemDashboardId, type Actor, type Dashboard, type DashboardCreateRequest, type DashboardUpdate, type DashboardWidget, type Page } from '@taskcup/shared';
import { AccessService, ApiError, Database, notFound } from '../../core';
import {siteDefaultShare} from '../../core/site-settings';
import {setWorkerTimeouts} from '../../core/issue-transfer';
import { byName, queryPage } from '../../core/pagination';
import type { IssueConnection } from '../issues';
import { ExternalLinks } from '../links';
import { BoardConfig, BoardSprints } from '../boards';
import { lockStoredQueryFields, possibleStoredFieldReferences, QueryService, SavedFilters, readableSharing, registerStoredQueryDependencies, requireShare, sharingProject } from '../query';
import { validateAgileGadget } from './agile-gadgets';
import { analyticalGadgetReference, validateAnalyticalGadget } from './analytical-gadgets';
import { customStatisticsReferences, readStatisticsFields } from './statistics-fields';
import { selectedProjects, validateProjectSelection } from './project-selection';

const missingDashboard = () => new ApiError(404, 'NOT_FOUND', 'Dashboard not found');
export const missingFilter = () => new ApiError(404, 'NOT_FOUND', 'Saved filter not found');
const ownerOnly = () => new ApiError(403, 'FORBIDDEN', 'Only the owner can change this dashboard');

function gadgetReference(widget: DashboardWidget | undefined) {
  if (!widget) return undefined;
  if (widget.kind === 'versionReport') return JSON.stringify([widget.kind, widget.projectId, widget.versionId, widget.boardId]);
  const selection = selectedProjects(widget);
  if (selection) return JSON.stringify([widget.kind, selection]);
  if ('boardId' in widget) return JSON.stringify([widget.kind, widget.boardId, widget.sprintId]);
  const reference = analyticalGadgetReference(widget);
  if (reference) return JSON.stringify([widget.kind, reference, widget.source]);
}

@Injectable()
export class Dashboards {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(QueryService) private readonly search: QueryService,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
    @Inject(ExternalLinks) private readonly links: ExternalLinks,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(BoardSprints) private readonly sprints: BoardSprints,
  ) {}

  readable(actor: Actor, projectOnly=false) {
    const share = readableSharing(this.access, actor, 'd',projectOnly);
    const predicate = projectOnly || actor.anonymous
      ? share.predicate
      : `(d.owner_id IS NULL OR ${share.predicate})`;
    return { values: share.values, sql: `SELECT d.id, d.owner_id AS "ownerId", d.name, ${share.share} AS share,
      d.columns, dashboard_read_widgets(d.widgets,d.widget_extensions) AS widgets, d.version, d.owner_id IS NULL AS system, EXISTS (SELECT FROM dashboard_favorites df
        WHERE df.user_id=${share.user} AND df.dashboard_id=d.id) AS favorite FROM dashboards d WHERE ${predicate}` };
  }

  list(actor: Actor, page: { limit: number; cursor?: string }, projectOnly=false): Promise<Page<Dashboard>> {
    return queryPage<Dashboard>(this.db, this.readable(actor, projectOnly), page, byName);
  }

  favorites(actor: Actor, page: { limit: number; cursor?: string }) {
    const source = this.readable(actor);
    return queryPage<Dashboard>(this.db, { ...source, sql: `SELECT * FROM (${source.sql}) d WHERE d.favorite` }, page, byName);
  }

  setFavorite(actor: Actor, id: string, favorite: boolean) {
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client, 'shared');
      const dashboard = await this.find(actor, id, client, 'share');
      if (favorite) {
        await client.query('INSERT INTO dashboard_favorites(user_id,dashboard_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [actor.id, dashboard.id]);
      } else {
        await client.query('DELETE FROM dashboard_favorites WHERE user_id=$1 AND dashboard_id=$2', [actor.id, dashboard.id]);
      }
      return { favorite };
    });
  }

  async copy(actor: Actor, id: string, input: Pick<DashboardCreateRequest, 'name' | 'share'>) {
    const {columns, widgets, fields} = await this.copyWidgets(actor, id);
    return this.insert(actor, {...input, share: input.share ?? {kind: 'private'}, columns, widgets}, fields);
  }

  private copyWidgets(actor: Actor, dashboardId: string) {
    return this.search.matchSnapshot(actor, async (client, prepare, bindings) => {
      const original = await this.find(actor, dashboardId, client);
      const reader = original.share.kind === 'public' && original.share.id
        ? {...actor, readProjectId: original.share.id} : actor;
      const ids = original.widgets.flatMap(({source}) => source?.kind === 'filter' ? [source.id] : []);
      const filters = await this.filters.readableTexts(reader, [...new Set(ids)], client);
      const copies: DashboardWidget[] = [];
      for (const widget of original.widgets) {
        const id = randomUUID();
        try {
          await this.validateWidget(client, prepare, reader, widget, filters, true, true);
          copies.push({...widget, id});
        } catch (error) {
          if (!(error instanceof ApiError) || ![400, 403, 404].includes(error.getStatus())) throw error;
          copies.push({id, column: widget.column, kind: 'unavailable'});
        }
      }
      const queries = new Set(copies.flatMap(item => item.source?.kind === 'tql' ? [item.source.q] : []));
      return {columns: original.columns, widgets: copies, fields: [...queries].flatMap(bindings)};
    });
  }

  async find(actor: Actor, id: string, connection: IssueConnection = this.db.pool, lock: boolean | 'share' = false) {
    const source = this.readable(actor);
    const parameter = '$' + source.values.push(id);
    const { rows: [row] } = await connection.query<Dashboard>(
      source.sql + ' AND d.id=' + parameter + (lock === 'share' ? ' FOR SHARE OF d' : lock ? ' FOR UPDATE OF d' : ''), source.values,
    );
    if (!row) throw missingDashboard();
    return row;
  }

  findWithin(actor: Actor, id: string, lockTimeout: number) {
    return this.db.transaction(async ({client}) => {
      await setWorkerTimeouts(client, lockTimeout);
      return this.find(actor, id, client);
    });
  }

  private assertVersion(version: number, current: Dashboard) {
    if (version !== current.version) throw new ApiError(409, 'CONFLICT', 'Dashboard changed. Reload and try again');
  }

  private assertColumns(columns: number, widgets: DashboardWidget[]) {
    if (widgets.some(widget => widget.column >= columns))
      throw new ApiError(400, 'INVALID_INPUT', 'Widget column is outside the dashboard layout');
  }

  private async validateSources(actor: Actor, widgets: DashboardWidget[], changedFields = widgets, changedReferences = widgets.filter(gadgetReference)) {
    if (!widgets.length && !changedFields.length && !changedReferences.length) return [];
    const sources = [...widgets, ...changedFields, ...changedReferences].flatMap(({source}) => source ? [source] : []);
    const ids = [...new Set(sources.flatMap(source => source.kind === 'filter' ? [source.id] : []))];
    const queryTexts = new Set(sources.flatMap(source => source.kind === 'tql' ? [source.q] : []));
    const pages = sources.filter(source => source.kind === 'page');
    return this.search.matchSnapshot(actor, async (client,prepare,bindings) => {
      const readable = await this.links.projectPages(actor, pages, client);
      if (pages.some(page => !readable.has(page.projectId + '/' + page.id))) throw notFound();
      const filters = await this.filters.readableTexts(actor, ids, client);
      if (ids.some(id => !filters.has(id))) throw missingFilter();
      for (const q of queryTexts) await prepare(q);
      const fields = new Set(changedFields);
      const references = new Set(changedReferences);
      for (const widget of new Set([...fields, ...references]))
        await this.validateWidget(client, prepare, actor, widget, filters, fields.has(widget), references.has(widget));
      return [...queryTexts].flatMap(bindings);
    });
  }

  private async validateWidget(
    client: Parameters<Parameters<QueryService['matchSnapshot']>[1]>[0],
    prepare: Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1],
    actor: Actor, widget: DashboardWidget, filters: Awaited<ReturnType<SavedFilters['readableTexts']>>,
    dimensions: boolean, references: boolean,
  ) {
    const source = widget.source;
    if (source?.kind === 'page') {
      const pages = await this.links.projectPages(actor, [source], client);
      if (!pages.has(source.projectId + '/' + source.id)) throw notFound();
      return;
    }
    const query = source?.kind === 'filter' ? filters.get(source.id) : source && {q: source.q, projectId: null};
    if (source?.kind === 'filter' && (!query || query.projectId && actor.readProjectId && query.projectId !== actor.readProjectId))
      throw missingFilter();
    const reader = query?.projectId ? {...actor, readProjectId: query.projectId} : actor;
    if (dimensions && (widget.kind === 'distribution' || widget.kind === 'matrix' || widget.kind === 'heatMap' || widget.kind === 'workloadPie'))
      await readStatisticsFields(client, q => prepare(q, reader), widget);
    if (!references) return;
    await validateProjectSelection(client, this.access, actor, widget);
    if (!query) {
      await validateAgileGadget(client, actor, widget, {access: this.access, config: this.config, sprints: this.sprints});
      return;
    }
    const plan = await prepare(query.q, reader);
    if (!analyticalGadgetReference(widget)) return;
    const scope = plan.selectProjects(this.access.accessibleProjects(reader));
    const {rows} = await client.query<{id: string}>(scope.sql, scope.values);
    await validateAnalyticalGadget(client, widget, rows.map(row => row.id));
  }

  async create(actor: Actor, input: DashboardCreateRequest) {
    this.assertColumns(input.columns, input.widgets);
    const fields = await this.validateSources(actor, input.widgets);
    return this.insert(actor, input, fields);
  }

  private insert(actor: Actor, input: DashboardCreateRequest, fields: Awaited<ReturnType<Dashboards['validateSources']>>) {
    const { share: chosenShare, name, columns, widgets } = input;
    return this.db.transaction(async ({client}) => {
      const share = chosenShare ?? await siteDefaultShare(client, actor);
      if (share.kind !== 'private') await this.access.lockPermissionChanges(client, 'shared');
      await requireShare(this.access, actor, share, client);
      await lockStoredQueryFields(client,fields,widgets.flatMap(customStatisticsReferences));
      const { rows: [row] } = await client.query<{ id: string }>(
        `INSERT INTO dashboards(owner_id,name,share_kind,project_id,group_id,columns,widgets)
          VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [actor.id, name, share.kind, sharingProject(share),
          share.kind === 'group' ? share.id : null, columns, JSON.stringify(widgets)],
      );
      return this.find(actor, row!.id, client);
    });
  }

  async update(actor: Actor, id: string, patch: DashboardUpdate, system = false) {
    let fields: Awaited<ReturnType<Dashboards['validateSources']>> = [];
    let dimensions: string[] = [];
    if (patch.widgets) {
      const current = await this.find(actor, id);
      if (!system && actor.id !== current.ownerId) throw ownerOnly();
      this.assertVersion(patch.version, current);
      const previous = new Map(current.widgets.map(widget => [widget.id, widget]));
      const changed = patch.widgets.filter(({ id, source }) => {
        const before = previous.get(id)?.source;
        if (!source) return false;
        if (source.kind === 'filter') return before?.kind !== 'filter' || before.id !== source.id;
        if (source.kind === 'tql') return before?.kind !== 'tql' || before.q !== source.q;
        return before?.kind !== 'page' || before.id !== source.id || before.projectId !== source.projectId;
      });
      const changedFields = patch.widgets.filter(widget => {
        const before = new Set(customStatisticsReferences(previous.get(widget.id)));
        return customStatisticsReferences(widget).some(field => !before.has(field));
      });
      const changedReferences = patch.widgets.filter(widget => {
        const reference = gadgetReference(widget);
        return reference !== undefined && reference !== gadgetReference(previous.get(widget.id));
      });
      fields = await this.validateSources(actor,changed,changedFields,changedReferences);
      const before = new Set(current.widgets.flatMap(customStatisticsReferences));
      dimensions = patch.widgets.flatMap(customStatisticsReferences).filter(field => !before.has(field));
    }
    return this.db.transaction(async tx => {
      const {client} = tx;
      if (patch.share && patch.share.kind !== 'private') await this.access.lockPermissionChanges(client, 'shared');
      const current = await this.find(actor, id, client, true);
      if (system) {
        if (id !== systemDashboardId || !await this.access.can(actor, 'dashboard.system.manage', {}, client, 'write'))
          throw new ApiError(403, 'FORBIDDEN', 'Only an administrator can configure the system dashboard');
      } else if (actor.id !== current.ownerId) throw ownerOnly();
      this.assertVersion(patch.version, current);
      const { name = current.name, share = current.share, columns = current.columns, widgets = current.widgets } = patch;
      this.assertColumns(columns, widgets);
      if (patch.share) await requireShare(this.access, actor, share, client);
      if (patch.widgets) await lockStoredQueryFields(client,fields,dimensions);
      await client.query(
        `UPDATE dashboards SET name=$2,share_kind=$3,project_id=$4,group_id=$5,columns=$6,widgets=$7,widget_extensions='{}',
          version=version+1 WHERE id=$1`,
        [id, name, share.kind, sharingProject(share),
          share.kind === 'group' ? share.id : null, columns, JSON.stringify(widgets)],
      );
      if (system) tx.publish({type: 'dashboard.system.changed', payload: {dashboardId: id, actorId: actor.id}});
      return this.find(actor, id, client);
    });
  }

  delete(actor: Actor, id: string) {
    return this.db.transaction(async ({ client }) => {
      const dashboard = await this.find(actor, id, client, true);
      if (actor.id !== dashboard.ownerId) throw ownerOnly();
      await client.query('DELETE FROM dashboards WHERE id=$1', [id]);
    });
  }

  async defaultFor(actor: Actor) {
    const source = this.readable(actor);
    const actorParameter = '$' + source.values.push(actor.id);
    const { rows: [row] } = await this.db.pool.query<{ id: string }>(
      `SELECT d.id FROM dashboard_defaults pref JOIN (${source.sql}) d ON d.id=pref.dashboard_id
       WHERE pref.user_id=${actorParameter}`, source.values,
    );
    return { id: row?.id ?? null };
  }

  setDefault(actor: Actor, id: string | null) {
    return this.db.transaction(async ({ client }) => {
      if (id === null) {
        await client.query('DELETE FROM dashboard_defaults WHERE user_id=$1', [actor.id]);
      } else {
        await this.find(actor, id, client, true);
        await client.query(
          `INSERT INTO dashboard_defaults(user_id,dashboard_id) VALUES ($1,$2) ON CONFLICT (user_id)
          DO UPDATE SET dashboard_id=excluded.dashboard_id`, [actor.id, id],
        );
      }
      return { id };
    });
  }
}

registerStoredQueryDependencies('dashboard-widget', ({access,actor,bind,read}) => {
  const sharing = readableSharing(access,actor,'d');
  return read(`SELECT widget->>'id' AS id,widget->>'kind' AS name,d.id AS "containerId",d.name AS "containerName",
    ARRAY[widget#>>'{source,q}'] AS queries,
    ARRAY(SELECT value FROM unnest(ARRAY[widget->>'field',widget->>'first',widget->>'second',
      CASE WHEN widget->>'dateField' LIKE 'cf[%' THEN widget->>'dateField' END]) value
      WHERE value IS NOT NULL) AS columns,
    ${bind(sharing.predicate,sharing.values)} AS readable,
    CASE WHEN d.share_kind='public' THEN d.project_id END AS "projectId",
    CASE WHEN widget#>>'{source,kind}'='filter' THEN widget#>>'{source,id}' END AS "filterId"
    FROM dashboards d CROSS JOIN LATERAL jsonb_array_elements(dashboard_read_widgets(d.widgets,d.widget_extensions)) widget
    WHERE ${possibleStoredFieldReferences("widget#>>'{source,q}'")} OR widget ?| ARRAY['field','first','second','dateField']
      OR widget#>>'{source,kind}'='filter'`);
});
