import {Inject, Injectable} from '@nestjs/common';
import type {Actor, Plan, PlanDependency} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {queryPage, readPageCursor} from '../../core/pagination';
import {BoardConfig} from '../boards';
import {QueryExecution, QueryService, SavedFilters} from '../query';
import {aggregateHierarchy} from '../timeline';
import {availableGroupingFields, groupPlanItems} from './grouping';
import {planNotFound, Plans} from './service';
import {draftIssueScope} from './draft-preview';
import {dependencyPageSource, dependencySort, type DependencyLink} from './work-dependencies';
import type {ItemPage, PlanPage} from './work-items-controller';
import {datesOutside, PlanWorkSchedules, rolledSpan, type SummaryIssue} from './work-schedules';
import {PlanWorkScope} from './work-scope';
import {planShape} from './work-shape';
import {incompleteStatus, planSortColumns, projectRows, readByProject, type Bind, type Fragment} from './work-sql';
import {summarySchedules} from './work-summary';
import {candidateScan, type WorkScope} from './work-visibility';

type ItemKey = {id:string;project_id:string;number:number;sort_value?:unknown};

@Injectable()
export class PlanWorkItems {
  private readonly scopes: PlanWorkScope;
  private readonly schedules: PlanWorkSchedules;

  constructor(
    @Inject(Plans) private readonly plans: Plans,
    @Inject(BoardConfig) boards: BoardConfig,
    @Inject(SavedFilters) filters: SavedFilters,
    @Inject(QueryExecution) private readonly execution: QueryExecution,
    @Inject(QueryService) private readonly queries: QueryService,
  ) {
    this.scopes = new PlanWorkScope(plans,boards,filters,queries);
    this.schedules = new PlanWorkSchedules(plans,this.scopes);
  }

  sourceProjects(client:PoolClient, actor:Actor, plan:Plan) {
    return this.scopes.sourceProjects(client,actor,plan);
  }

  workItemScope(client:PoolClient,actor:Actor,plan:Plan,ids?:readonly string[],includeBatch = false) {
    return this.scopes.workItemScope(client,actor,plan,ids,includeBatch);
  }

  scopedIssueIds(client: PoolClient, actor: Actor, plan: Plan, ids: readonly string[]) {
    return this.scopes.scopedIssueIds(client,actor,plan,ids);
  }

  groupingFields(actor:Actor, id:string, signal?:AbortSignal) {
    return this.execution.run(actor,async client => {
      const plan = await this.plans.require(actor,id,client);
      const projects = await this.scopes.sourceProjects(client,actor,plan);
      return {fields:await availableGroupingFields(client,plan,projects)};
    },'interactive',signal);
  }

  private read<T>(
    actor: Actor, planId: string, scenarioId: string|undefined,
    work: (client: PoolClient, plan: Plan, scenario: string, scope: WorkScope) => Promise<T>,
    signal?: AbortSignal, batch = false,
  ) {
    return this.execution.run(actor, async client => {
      const plan = await this.plans.require(actor,planId,client);
      const scenario = scenarioId ?? plan.defaultScenarioId;
      const {rows:[state]} = await client.query<{version:number;hasCreates:boolean}>(
        `SELECT version,EXISTS(SELECT FROM plan_draft_creates c WHERE c.scenario_id=s.id) AS "hasCreates"
         FROM plan_scenarios s WHERE s.plan_id=$1 AND s.id=$2`,[plan.id,scenario],
      );
      if (!state) throw planNotFound();
      const scope = await this.scopes.workItemScope(client,actor,plan,undefined,batch);
      const projects = state.hasCreates && plan.canEdit && await this.plans.access.can(actor,'plans.change',{},client,'write')
        ? await this.scopes.sourceProjects(client,actor,plan) : undefined;
      const selected = projects ? draftIssueScope(scope,scenario,this.plans.access,actor,projects) : scope;
      return work(client,plan,scenario,{...selected,scenarioVersion:state.version});
    }, 'interactive', signal);
  }

  private context(plan: Plan, actor: Actor, scenario: string, kind: string) {
    return ['plans',kind,actor.id,plan.id,plan.version,scenario].join('/');
  }

  page(actor: Actor, id: string, page: ItemPage, signal?: AbortSignal) {
    return this.read(actor,id,page.scenarioId,async (client,plan,scenario,scope) => {
      const ordered = await this.orderItems(client,plan,actor,scenario,scope,page);
      const ids = ordered.items.map(({id}) => id);
      const byId = await this.schedules.details(client,plan,actor,scenario,ids,scope.draftProjects);
      const items = ids.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
      await groupPlanItems(client,this.queries,actor,items,[page.groupBy,page.colorBy]);
      return {items,nextCursor:ordered.nextCursor};
    },signal);
  }

  private async orderItems(client:PoolClient, plan:Plan, actor:Actor, scenario:string, scope:WorkScope, page:ItemPage) {
    const sort = page.sort;
    const direction = page.direction ?? 'asc';
    const sortExpression = sort && planSortColumns[sort];
    const cursorContext = this.context(plan,actor,scenario,['items',scope.scenarioVersion,sort ?? '',page.showCompleted !== false].join('/'));
    const order = {
      keys:[...(sortExpression ? [{column:'sort_value' as const,direction,nulls:'last' as const}] : []),
        {column:'project_id' as const,direction}],
      id:{column:'number' as const,direction},
    };
    if (!sort && scope.directProjects?.size && !scope.draftProjects) {
      const after = page.cursor ? await readPageCursor<ItemKey>(this.plans.db,cursorContext,order,page.cursor,client) : [];
      const range = this.orderedProjectRows(scope,scope.directProjects,page,'i.id,i.project_id,i.number',after);
      // Bitmap scans lose index order and collect every match before LIMIT.
      // The participant indexes can seek directly to the page's issue number.
      if (scope.participantScan) await client.query('SET LOCAL enable_bitmapscan=off');
      const result = await queryPage<ItemKey>(this.plans.db,{...range,cursorContext,tupleCursor:true},page,order,client);
      if (scope.participantScan) await client.query('SET LOCAL enable_bitmapscan=DEFAULT');
      return result;
    }
    const candidates = sortExpression ? readByProject(scope,scope.directProjects) : scope;
    const values: unknown[] = [...candidates.values];
    const drafts = sort === 'estimate' || sort === 'targetStart' || sort === 'targetEnd'
      ? `LEFT JOIN plan_drafts d ON d.issue_id=i.id AND d.scenario_id=$${values.push(scenario)}` : '';
    return queryPage<ItemKey>(this.plans.db, {
      sql: `SELECT i.id,i.project_id,i.number${sortExpression ? ',' + sortExpression + ' AS sort_value' : ''}
        FROM (${candidates.sql}) i ${drafts} ${sort === 'status' ? 'JOIN issue_statuses s ON s.id=i.status_id' : ''}
        ${sort === 'key' ? 'JOIN projects project ON project.id=i.project_id' : ''}
        ${page.showCompleted === false ? 'WHERE ' + incompleteStatus : ''}`,
      values,cursorContext,
      constantSortColumns:scope.oneProject ? ['project_id'] : [],
    },page,order,client);
  }

  private orderedProjectRows(
    scope:WorkScope, projects:ReadonlySet<string>, page:Pick<ItemPage,'direction'|'limit'|'showCompleted'>,
    columns:string, [afterProject,afterNumber]:readonly (string|null)[] = [],
  ):Fragment {
    const range = scope.projectRange ?? scope;
    const values = [...range.values];
    const bind:Bind = value => '$' + values.push(value);
    const keys = bind([...projects]);
    const direction = page.direction === 'desc' ? 'DESC' : 'ASC';
    const ascending = direction === 'ASC';
    const cmp = ascending ? '>' : '<';
    const projectKey = afterProject ? bind(afterProject) + '::uuid' : undefined;
    const issueNumber = afterNumber ? bind(afterNumber) + '::int' : undefined;
    const start = ascending ? '-2147483648' : '2147483647';
    const numberRange = projectKey && issueNumber ? `
      AND i.number${cmp}=CASE WHEN p.id=${projectKey} THEN ${issueNumber} ELSE ${start} END
      AND (p.id<>${projectKey} OR i.number<>${issueNumber})` : '';
    const limit = bind(page.limit+1);
    // The global page can only contain a prefix of each project's range.
    // The index can satisfy the single-project order without an incremental sort.
    return {sql:`SELECT page.* FROM (
        SELECT id FROM unnest(${keys}::uuid[]) project(id) ${projectKey ? 'WHERE id' + cmp + '=' + projectKey : ''}
        ORDER BY id ${direction}
      ) p CROSS JOIN LATERAL (
        SELECT ${columns} FROM (${range.sql}) i WHERE i.project_id=p.id
        ${numberRange} ${page.showCompleted === false ? 'AND ' + incompleteStatus : ''}
        ORDER BY i.number ${direction} LIMIT ${limit}
      ) page ORDER BY p.id ${direction},page.number ${direction} LIMIT ${limit}`,values};
  }

  capacityItems(actor:Actor,id:string,scenarioId:string|undefined,limit:number,hydrate:boolean,signal:AbortSignal) {
    return this.read(actor,id,scenarioId,async (client,plan,scenario,scope) => {
      if (!hydrate) {
        const candidates = candidateScan(scope);
        const {rows:[result]} = await client.query<{truncated:boolean}>(
          `SELECT count(*)>$${candidates.values.length+1} AS truncated FROM (
            SELECT 1 FROM (${candidates.sql}) visible LIMIT $${candidates.values.length+1}+1
          ) candidates`,[...candidates.values,limit],
        );
        return {items:[],truncated:result!.truncated};
      }
      if (!scope.draftProjects && !await this.schedules.hasHierarchy(client,scenario,scope)) {
        const page = scope.directProjects?.size ? this.orderedProjectRows(scope,scope.directProjects,{limit},'i.*') : {
          sql:`SELECT i.* FROM (${scope.sql}) i ORDER BY i.project_id,i.number LIMIT $${scope.values.length+1}`,
          values:[...scope.values,limit+1],
        };
        const rows = await this.schedules.readScheduleRows(client,actor,scenario,page,undefined,true);
        return {items:this.schedules.capacityFields(rows.slice(0,limit)),truncated:rows.length > limit};
      }
      const page = await this.orderItems(client,plan,actor,scenario,scope,{limit});
      const truncated = page.nextCursor !== null;
      if (!page.items.length) return {items:[],truncated};
      const ids = page.items.map(({id:issueId}) => issueId);
      const rows = await this.schedules.scheduleRows(client,plan,actor,scenario,ids,scope.draftProjects,true);
      const rollups = aggregateHierarchy(rows,rolledSpan);
      return {items:this.schedules.capacityFields(rows.filter(({key}) => key !== null),rollups),truncated};
    },signal);
  }

  dependencies(actor: Actor, id: string, page: PlanPage, signal?: AbortSignal) {
    return this.read(actor,id,page.scenarioId,async (client,plan,scenario,scope) => {
      const context = this.context(plan,actor,scenario,'dependencies');
      const {sql,values,useSetJoins} = await dependencyPageSource(this.plans.db,client,scope,page,context);
      if (useSetJoins) await client.query('SET LOCAL enable_nestloop=off');
      const links = await queryPage<DependencyLink>(this.plans.db, {
        sql,values,tupleCursor:true,cursorContext:context,
      },page,dependencySort,client);
      if (useSetJoins) await client.query('SET LOCAL enable_nestloop=DEFAULT');
      const ids = [...new Set(links.items.flatMap(({fromId,toId}) => [fromId,toId]))];
      const items = await this.schedules.dependencyDates(client,plan,actor,scenario,ids,scope.draftProjects);
      const dependencies: PlanDependency[] = links.items.flatMap(link => {
        const from = items.get(link.fromId);
        const to = items.get(link.toId);
        if (!from || !to) return [];
        const conflict = from.end !== null && to.start !== null && from.end >= to.start;
        return [{...link,fromKey:from.key,toKey:to.key,conflict}];
      });
      return {items:dependencies,nextCursor:links.nextCursor};
    },signal,true);
  }

  summary(actor: Actor, id: string, scenarioId?: string, signal?: AbortSignal) {
    return this.read(actor,id,scenarioId,async (client,plan,scenario,scope) => {
      const projects = scope.directProjects ?? await this.scopes.sourceProjects(client,actor,plan);
      const shape = await planShape(client,scope);
      const indexed = shape.links === 'issues';
      const scan = indexed ? scope : scope.batch!;
      const baselineScope = !indexed && scope.draftProjects
        ? draftIssueScope({...scope,...scan},scenario,this.plans.access,actor,scope.draftProjects) : scan;
      const ranged = !scope.draftProjects && !scope.participantScan && scope.projectRange && scope.directProjects?.size
        ? projectRows(scope.projectRange,scope.directProjects) : undefined;
      const held = shape.held || shape.links === 'set';
      const scoped = ranged ?? (held ? candidateScan(scope) : readByProject(baselineScope,scope.directProjects));
      const {baseline,related} = await summarySchedules(client,this.plans.access,actor,scenario,scope,scoped,projects,shape);
      const {day,...totals} = baseline;
      const summary = {...totals,parentDateConflicts:0};
      const rollups = aggregateHierarchy(related,rolledSpan);
      const items = new Map<string,SummaryIssue>();
      for (const item of related) items.set(item.id,item);
      for (const item of related) {
        const {start,end} = rolledSpan(item,rollups.get(item.id));
        const parent = item.parentId && items.get(item.parentId);
        if ((!item.start || !item.end) && start && end && end >= start) summary.scheduled++;
        if (!item.end && item.status !== 'done' && end && end < day) summary.overdue++;
        if (parent && datesOutside(start,end,parent.start,parent.end)) summary.parentDateConflicts++;
        for (const targetId of item.links ?? []) {
          const target = items.get(targetId);
          const targetStart = target?.start ?? rollups.get(targetId)?.rolledUpStart;
          if (end && targetStart && end >= targetStart) summary.dependencyConflicts++;
        }
      }
      return summary;
    },signal,true);
  }
}
