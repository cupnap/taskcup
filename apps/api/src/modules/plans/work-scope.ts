import {tokenAllows, type Actor, type Plan} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError, visibleIssues} from '../../core';
import type {BoardConfig} from '../boards';
import type {QueryService, SavedFilters} from '../query';
import type {Plans} from './service';
import {filteredIssues, type Bind} from './work-sql';
import {directVisibility, type ProjectIssueGrant, type ProjectScan, type WorkVisibility} from './work-visibility';

function missingSource(error: unknown) {
  return error instanceof ApiError && (error.getStatus() === 404 || (error.getStatus() === 400 &&
    (error.getResponse() as {error:{code:string}}).error.code === 'TQL_INVALID'));
}

// Which issues of a plan's sources the viewer can read, as SQL fragments.
export class PlanWorkScope {
  constructor(
    private readonly plans: Plans,
    private readonly boards: BoardConfig,
    private readonly filters: SavedFilters,
    private readonly queries: QueryService,
  ) {}

  private async sourceContext(client:PoolClient, actor:Actor, plan:Plan) {
    const projects = new Set((await this.plans.readableSources(
      actor,plan.sources.filter(({kind}) => kind === 'project'),client,
    )).map(({id}) => id.toLowerCase()));
    const queries = new Map<string,{reader:Actor;q:string}>();
    for (const source of plan.sources) {
      try {
        if (source.kind === 'board') {
          const board = await this.boards.readable(actor,source.id,client);
          const {q,reader} = await this.boards.filterContext(actor,board,client);
          if (q === undefined) projects.add(board.projectId);
          else queries.set(JSON.stringify([reader.readProjectId,q]),{q,reader});
        }
        if (source.kind === 'filter') {
          const {q,share} = await this.filters.find(actor,source.id,client);
          const reader = share.kind === 'public' && share.id ? {...actor,readProjectId:share.id} : actor;
          queries.set(JSON.stringify([reader.readProjectId,q]),{q,reader});
        }
      } catch (error) {
        if (!missingSource(error)) throw error;
      }
    }
    return {projects,queries};
  }

  async sourceProjects(client:PoolClient, actor:Actor, plan:Plan) {
    const {projects,queries} = await this.sourceContext(client,actor,plan);
    for (const {reader,q} of queries.values()) {
      try {
        const scope = await this.queries.boardProjectScope(client,reader,q,reader.readProjectId);
        const {rows} = await client.query<{id:string}>(scope.sql,scope.values);
        for (const {id} of rows) projects.add(id);
      } catch (error) {
        if (!missingSource(error)) throw error;
      }
    }
    if (!projects.size) return projects;
    const allowed = this.plans.access.accessibleProjects(actor,'issue.view','read');
    const {rows} = await client.query<{id:string}>(
      `SELECT allowed.id FROM (${allowed.sql}) allowed JOIN projects p USING(id)
       WHERE NOT p.archived AND p.id=ANY($${allowed.values.length + 1}::uuid[])`,
      [...allowed.values,[...projects]],
    );
    return new Set(rows.map(({id}) => id));
  }

  async workItemScope(client:PoolClient,actor:Actor,plan:Plan,ids?:readonly string[],includeBatch = false) {
    const {projects,queries} = await this.sourceContext(client,actor,plan);
    if (!ids && !queries.size && projects.size && plan.exclusions.statusIds.length) {
      // Statuses belong to their issue's project. A project with every status
      // excluded contributes neither issues nor dependency endpoints.
      const {rows} = await client.query<{project_id:string}>(
        'SELECT DISTINCT project_id FROM issue_statuses WHERE project_id=ANY($1::uuid[]) AND id<>ALL($2::uuid[])',
        [[...projects],plan.exclusions.statusIds],
      );
      const remaining = new Set(rows.map(({project_id}) => project_id));
      for (const project of projects) if (!remaining.has(project)) projects.delete(project);
    }
    const visibility = await this.planVisibility(client,actor,projects,queries.size === 0);
    const filters:((bind:Bind) => string)[] = [];
    for (const {reader,q} of queries.values()) {
      try {
        filters.push(await this.queries.boardFilterRows(client,reader,null,[q],ids));
      } catch (error) {
        // A nested saved filter can be unshared after the plan has been created.
        if (!missingSource(error)) throw error;
      }
    }
    const build = (heap:boolean,scan?:ProjectScan) => {
      if (!projects.size && !filters.length) return {sql:'SELECT i.* FROM issues i WHERE FALSE',values:[]};
      const byId = Boolean(ids && !filters.length);
      const visible = visibility.read(heap || byId,scan);
      // Unused parameters cannot be typed: bind the visibility only if it is read.
      const values:unknown[] = projects.size ? [...visible.values] : [];
      const bind:Bind = value => '$' + values.push(value);
      const {completedBeforeDays,typeIds,statusIds,issueIds} = plan.exclusions;
      const excludedTypes = typeIds.length ? bind(typeIds) + '::uuid[]' : undefined;
      const sources = filters.length || scan ? undefined : `i.project_id=ANY(${bind([...projects])}::uuid[])`;
      const conditions = [
        sources && (heap || byId ? `CASE WHEN ${sources} THEN true ELSE false END` : sources),
        '(i.project_id IN (SELECT id FROM projects WHERE archived)) IS FALSE',
        excludedTypes ? `i.type_id NOT IN (SELECT t.id FROM issue_types t
          WHERE t.id=ANY(${excludedTypes}) OR t.catalogue_id=ANY(${excludedTypes}))` : '',
        statusIds.length ? `i.status_id<>ALL(${bind(statusIds)}::uuid[])` : '',
        issueIds.length ? `i.id<>ALL(${bind(issueIds)}::uuid[])` : '',
        completedBeforeDays === null ? '' : `NOT (
          i.status_id IN (SELECT id FROM issue_statuses WHERE category='done')
          AND coalesce(i.resolved_at,i.updated_at)<statement_timestamp()-${bind(completedBeforeDays)}::int*interval '1 day'
        )`,
        ids ? (byId ? 'i.id=requested.id' : `i.id=ANY(${bind(ids)}::uuid[])`) : '',
      ];
      const read = `SELECT i.* FROM ${filters.length ? filteredIssues(visible,projects,filters,bind,ids) : '(' + visible.sql + ')'} i WHERE `
        + conditions.filter(Boolean).join(' AND ');
      // The schedule neighborhood is already a set of IDs. A loose array
      // filter can read an unrelated global index with stale statistics.
      const sql = byId ? `SELECT selected.* FROM (SELECT DISTINCT unnest(${bind(ids)}::uuid[]) AS id) requested
        CROSS JOIN LATERAL (${read} OFFSET 0) selected` : read;
      return {sql,values};
    };
    return {
      ...build(false),batch:includeBatch ? build(filters.length > 0) : undefined,
      oneProject:projects.size === 1 && !filters.length,
      directProjects:filters.length ? undefined : projects,
      // Link endpoints are already keyed by issue ID. Keep project and
      // liveness checks as filters so stale statistics favor an ID probe.
      endpointLookup:filters.length ? undefined : () => build(true),
      mayHideEndpoints:!visibility.complete || Object.values(plan.exclusions).some(value => Array.isArray(value) ? value.length : value !== null),
      participantScan:!ids && visibility.restricted ? build(false,'participants') : undefined,
      projectRange:ids || filters.length ? undefined : build(false,'range'),
    };
  }

  private async planVisibility(
    client:PoolClient,actor:Actor,projects:ReadonlySet<string>,direct:boolean,
  ):Promise<WorkVisibility> {
    if (direct && projects.size && tokenAllows(actor,'issue.view')) {
      const grants = this.plans.access.issueVisibilityGroups(actor,[...projects],'denied');
      if (grants) {
        const {rows} = await client.query<ProjectIssueGrant>(grants.sql,[...grants.values]);
        return directVisibility(actor,projects,rows);
      }
    }
    return {read:heap => visibleIssues(this.plans.access,actor,false,heap || undefined)};
  }

  async scopedIssueIds(client: PoolClient, actor: Actor, plan: Plan, ids: readonly string[]) {
    if (!ids.length) return new Set<string>();
    const scope = await this.workItemScope(client,actor,plan,ids);
    const {rows} = await client.query<{id:string}>(`SELECT id FROM (${scope.sql}) scoped`,[...scope.values]);
    return new Set(rows.map(({id}) => id));
  }

}
