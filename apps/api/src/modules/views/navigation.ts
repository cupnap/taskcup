import {Inject, Injectable} from '@nestjs/common';
import {navigationTargetKindSchema, tokenAllows, type Actor, type NavigationEntry, type NavigationTarget} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database} from '../../core';
import {queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {BoardConfig} from '../boards';
import {Dashboards} from '../dashboard';
import {SavedFilters} from '../query';

type Kind = NavigationTarget['kind'];
type Mode = 'recent' | 'starred';
type Page = {limit: number; cursor?: string};
type Source = {sql: string; values: readonly unknown[]};
// The plans module supplies its permission-filtered id and name projection.
export type PlanNavigationSource = (actor: Actor) => Source | undefined;
type EntryRow = Omit<NavigationEntry, 'projectId' | 'visitedAt'> & {projectId: string | null; visitedAt: Date | null};
type RecentIssueRow = {id: string; key: string; title: string; projectId: string; visitedAt: Date};

const missing = () => new ApiError(404, 'NOT_FOUND', 'Navigation target not found');
const emptyTargets = 'SELECT NULL::uuid AS id,NULL::text AS kind,NULL::text AS name,NULL::uuid AS "projectId",false AS favorite WHERE FALSE';

function present({projectId, visitedAt, ...entry}: EntryRow): NavigationEntry {
  return {...entry, ...(projectId && {projectId}), visitedAt: visitedAt?.toISOString() ?? null};
}

@Injectable()
export class ViewNavigation {
  private planSource?: PlanNavigationSource;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(BoardConfig) private readonly boards: BoardConfig,
    @Inject(Dashboards) private readonly dashboards: Dashboards,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
  ) {}

  registerPlanSource(source: PlanNavigationSource) {
    if (this.planSource) throw Error('Plan navigation source already registered');
    this.planSource = source;
    return () => {
      if (this.planSource === source) this.planSource = undefined;
    };
  }

  private sources(actor: Actor, kinds: readonly Kind[], values: unknown[], requireFilterWrite = false) {
    const at = (source: Source) => {
      const offset = values.length;
      values.push(...source.values);
      return source.sql.replace(/\$(\d+)/g, (_, index: string) => '$' + (offset + Number(index)));
    };
    const sources = kinds.flatMap(kind => {
      switch (kind) {
        case 'project':
          return [`SELECT p.id,'project' AS kind,p.name,p.id AS "projectId",false AS favorite
            FROM (${at(this.access.accessibleProjects(actor, 'project.view', 'read'))}) allowed
            JOIN projects p ON p.id=allowed.id`];
        case 'board':
          return tokenAllows(actor, 'board.view') ? [`SELECT b.id,'board' AS kind,b.name,b."projectId",false AS favorite
            FROM (${at(this.boards.directory(actor))}) b`] : [];
        case 'dashboard':
          return tokenAllows(actor, 'dashboard.view') ? [`SELECT d.id,'dashboard' AS kind,d.name,NULL::uuid AS "projectId",false AS favorite
            FROM (${at(this.dashboards.readable(actor))}) d`] : [];
        case 'filter':
          return tokenAllows(actor, 'query.search') && (!requireFilterWrite || tokenAllows(actor, 'query.filters.write', true))
            ? [`SELECT f.id,'filter' AS kind,f.name,NULL::uuid AS "projectId",f.favorite
              FROM (${at(this.filters.readable(actor))}) f`] : [];
        case 'plan': {
          const source = this.planSource?.(actor);
          return source ? [`SELECT p.id,'plan' AS kind,p.name,NULL::uuid AS "projectId",false AS favorite
            FROM (${at(source)}) p`] : [];
        }
      }
    });
    return sources.join(' UNION ALL ') || emptyTargets;
  }

  async list(actor: Actor, mode: Mode, page: Page) {
    const values: unknown[] = [actor.id];
    const source = this.sources(actor, navigationTargetKindSchema.options, values);
    const sql = `SELECT target.id,target.kind,target.name,target."projectId",n.visited_at AS "visitedAt",
        (target.favorite OR coalesce(n.starred,false)) AS starred
      FROM (${source}) target LEFT JOIN views_navigation n
      ON n.user_id=$1 AND n.kind=target.kind AND n.target_id=target.id
      WHERE ${mode === 'recent' ? 'n.visited_at IS NOT NULL' : '(target.favorite OR n.starred)'}`;
    const result = await queryPage<EntryRow>(this.db, {sql, values, cursorContext: 'views-navigation:' + actor.id + ':' + mode}, page, {
      keys: [{column: mode === 'recent' ? 'visitedAt' : 'name', direction: mode === 'recent' ? 'desc' : 'asc'}, {column: 'kind'}],
      id: {column: 'id'},
    });
    return {...result, items: result.items.map(present)};
  }

  async recentIssues(actor: Actor, page: Page) {
    if (!tokenAllows(actor, 'issue.view')) throw new ApiError(403, 'FORBIDDEN', 'Issue read permission required');
    const visible = this.access.visibleIssues(actor);
    const result = await queryPage<RecentIssueRow>(this.db, {
      sql: `SELECT v.issue_id AS id,issue.key,issue.title,issue."projectId",v.viewed_at AS "visitedAt"
        FROM query_issue_views v JOIN LATERAL (
          SELECT p.key || '-' || i.number AS key,i.title,i.project_id AS "projectId"
          FROM (${visible.sql}) i JOIN projects p ON p.id=i.project_id WHERE i.id=v.issue_id LIMIT 1
        ) issue ON true
        WHERE v.user_id=$${visible.values.length + 1}`,
      values: [...visible.values, actor.id], cursorContext: 'views-recent-issues:' + actor.id,
    }, page, {keys: [{column: 'visitedAt', direction: 'desc'}], id: {column: 'id'}});
    return {...result, items: result.items.map(item => ({...item, visitedAt: item.visitedAt.toISOString()}))};
  }

  async get(actor: Actor, target: NavigationTarget) {
    const values: unknown[] = [actor.id, target.id];
    const source = this.sources(actor, [target.kind], values);
    const {rows: [row]} = await this.db.pool.query<EntryRow>(
      `SELECT t.id,t.kind,t.name,t."projectId",n.visited_at AS "visitedAt",
        (t.favorite OR coalesce(n.starred,false)) AS starred
      FROM (${source}) t LEFT JOIN views_navigation n ON n.user_id=$1 AND n.kind=t.kind AND n.target_id=t.id
      WHERE t.id=$2`, values);
    if (!row) throw missing();
    return present(row);
  }

  private async requireTargets(actor: Actor, targets: NavigationTarget[], client: PoolClient, writeFilter = false) {
    const values: unknown[] = [targets.map(target => target.kind), targets.map(target => target.id)];
    const kinds = [...new Set(targets.map(target => target.kind))];
    const source = this.sources(actor, kinds, values, writeFilter);
    const {rows: [row]} = await client.query<{count: number}>(
      `SELECT count(*)::int AS count FROM unnest($1::text[],$2::uuid[]) AS input(kind,id)
        JOIN (${source}) t ON t.id=input.id AND t.kind=input.kind`, values);
    if (row?.count !== targets.length) throw missing();
  }

  async visit(actor: Actor, input: NavigationTarget[]) {
    const targets = [...new Map(input.map(target => [target.kind + ':' + target.id.toLowerCase(), target])).values()];
    await this.db.transaction(async ({client}) => {
      await requireLiveMutationToken(client, actor);
      await this.requireTargets(actor, targets, client);
      await client.query(`INSERT INTO views_navigation AS n(user_id,kind,target_id,visited_at)
        SELECT $1,kind,id,statement_timestamp() FROM unnest($2::text[],$3::uuid[]) AS input(kind,id) ORDER BY kind,id
        ON CONFLICT(user_id,kind,target_id) DO UPDATE SET visited_at=greatest(n.visited_at,excluded.visited_at)`,
        [actor.id, targets.map(t => t.kind), targets.map(t => t.id)]);
    });
  }

  async star(actor: Actor, target: NavigationTarget, starred: boolean) {
    await this.db.transaction(async ({client}) => {
      await requireLiveMutationToken(client, actor);
      if (target.kind === 'filter' && !tokenAllows(actor, 'query.filters.write', true))
        throw new ApiError(403, 'FORBIDDEN', 'Filter write permission required');
      await this.requireTargets(actor, [target], client, true);
      if (target.kind === 'filter') {
        await this.filters.find(actor, target.id, client, 'share');
        await this.filters.savePreferences(actor, target.id, {favorite: starred}, client);
        return;
      }
      await client.query(`INSERT INTO views_navigation(user_id,kind,target_id,starred) VALUES($1,$2,$3,$4)
        ON CONFLICT(user_id,kind,target_id) DO UPDATE SET starred=excluded.starred`, [actor.id, target.kind, target.id, starred]);
    });
  }
}
