import {registeredPerson} from '../../core/selectable-people';
import { Inject, Injectable } from '@nestjs/common';
import {localizationText, systemFieldAlias, queryExportColumn, type Action, type Actor, type QueryCell, type QueryColumn, type QueryExportPolicy, type QueryIssue} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { IssueConnection } from '../issues';
import { AccessService, ApiError, Database, intersectReadScopes, visibleDocumentIssueRows, visibleIssueSet, visibleIssues, visibleSearchIssues } from '../../core';
import { guestDirectoryFilter } from '../../core/guest-access';
import {demoMode} from '../../core/demo-mode';
import {constantText, localeSql} from '../../core/issue-constant-text';
import { queryPage } from '../../core/pagination';
import { globalSearch, hydrateSearchPage } from './fulltext';
import { compileTql, type QueryCompilationScope } from './compiler';
import {readPlanCount,readPlanPage} from './search-page';
import type {CustomSortScope} from './compiler-sort';
import type {CatalogueLookups} from './compiler-constants';
import {storedQueryBindings, type StoredQueryBinding} from './stored-fields';
import { parseTql, type Expression } from './parser';
import {
  bindQueryScope, QueryFields, queryFieldAt, staticQueryFields,
  type QueryFieldAudience, type QueryFieldCatalog, type Field, type QueryProjectScope, type QueryScope,
} from './fields';
import { QueryExecution, type QueryWorkload } from './execution';
import { bindQueryLocale, invalid, lockQueryIndexLanguage, queryLanguage, withTransactionalQueryLocale } from './errors';
import { expandFilterReferences, usesQueryIndex } from './filter-references';
import { searchError } from './jql-text';
import { validateGeneratedJqlReferences } from './jql-references';
import { resolveIssueColumns, selectProjection } from './projection';
import {boardCandidateProjects, boardRowsForCandidateIds, boardScopeForIds, boardTextCandidateIds, projectBoardIssueRows, renderBoardRows} from './board-rows';
import {boardCountAxes, boardCountRows, type BoardCountSummary, type BoardCountToolbar} from './board-counts';
import { projectPluginQueryFunctions } from './plugin-functions';
import {visibleQueryFields} from './visible-fields';
import {queryIssueRows} from './visible-rows';
import {MissingPluginQueryResult, PluginQueryResolver} from './plugin-query-resolver';
import {checkValues} from './search-values';
import {searchCursor} from './search-cursor';
import {compatibilityPage, withLegacySearchContexts} from './legacy-search-cursor';
import {lockSubscriptionIssues} from './subscription-visibility';

// Transactional callers may construct an actor without going through HTTP authentication.
async function queryReader(client: IssueConnection, actor: Actor): Promise<Actor> {
  if (actor.guest !== undefined || actor.anonymous) return actor;
  const {rowCount} = await client.query('SELECT FROM policy_guests WHERE user_id=$1', [actor.id]);
  return {...actor, guest: Boolean(rowCount)};
}

type ResolveReader = (client: PoolClient) => Promise<Actor>;

type RequestPage = { q: string; limit: number; cursor?: string; columns?: QueryColumn[]; legacySkip?:number };
type Plan = ReturnType<typeof compileTql>;
export type BoardRulePredicate = (query: string, bind: (value: unknown) => string, candidateTable?: string) => string;
type BindValue = (value: unknown) => string;
export type BoardFilterRows = {
  (bind: BindValue, compact?: boolean): string;
  matchingIds: (bind: BindValue, ids: string | readonly string[], compact?: boolean) => string;
  textCandidateIds?: ReturnType<typeof boardTextCandidateIds>;
  summarize?: (bind: BindValue, filters: BoardCountToolbar) => Promise<BoardCountSummary | undefined>;
};

const functions = [
  'currentUser()',
  'membersOf("")',
  'now()',
  'startOfDay()',
  'endOfDay()',
  'startOfWeek()',
  'endOfWeek()',
  'startOfMonth()',
  'endOfMonth()',
  'startOfYear()',
  'endOfYear()',
  'currentLogin()',
  'lastLogin()',
  'openSprints()',
  'futureSprints()',
  'closedSprints()',
  'cascadeOption("", "")',
  'choiceOption("")',
];
export function queryFieldOperators(field: Field & { name: string }) {
  if (field.operators) return field.operators;
  const result: string[] = [];
  if (field.kind !== 'search' || field.search === 'description' || field.search === 'summary') {
    result.push('=', '!=', 'IN', 'NOT IN');
    if (field.kind !== 'labels') result.push('>', '>=', '<', '<=');
  }
  if (field.kind === 'search' || field.name === 'key') result.push('~', '!~');
  result.push('IS EMPTY', 'IS NOT EMPTY');
  if (field.history) result.push('WAS', 'CHANGED');
  return result;
}

function availableFunctions(catalog: QueryFieldCatalog) {
  const extensions = [...catalog.values()].flatMap(field =>
    [...(field.setFunctions?.values() ?? [])].flatMap(set =>
      typeof set === 'object' && set.suggestion ? [set.suggestion] : [],
    ),
  );
  return [...new Set([...functions, ...extensions])];
}


// Only the built-in user comparison has a separate stable subject. The
// other functions may authorize group or participation data as the reader.
export function canDelegateBoardFilter(source: string) {
  const actorBound = (field: {text:string;kind:string}) =>
    !!queryFieldAt(staticQueryFields(),field.text,field.kind === 'string')?.actorJoin;
  function independent(expression?: Expression): boolean {
    if (!expression) return true;
    if (expression.kind === 'not') return independent(expression.child);
    if (expression.kind !== 'predicate') return expression.children.every(independent);
    const {field, values, changedFrom, changedTo} = expression;
    if (actorBound(field)) return false;
    return [...values, changedFrom, changedTo].every(value => {
      if (!value?.args) return true;
      const functionName = value.token.text.toLowerCase();
      return functionName === 'currentuser' && !value.args.length && ['assignee', 'reporter'].includes(field.text.toLowerCase());
    });
  }
  const {where, order} = parseTql(source);
  return order.every(({field}) => !actorBound(field)) && independent(where);
}

@Injectable()
export class QueryService {
  constructor(
    @Inject(QueryFields) private readonly fields: QueryFields,
    @Inject(QueryExecution) private readonly execution: QueryExecution,
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(PluginQueryResolver) private readonly pluginQueries: PluginQueryResolver,
  ) {}

  async timed<T>(
    actor: Actor,
    work: (client: PoolClient, catalog: QueryFieldCatalog, reader: Actor, audience: QueryFieldAudience) => Promise<T>,
    kind: QueryWorkload = 'interactive',
    signal?: AbortSignal,
    resolveReader?: ResolveReader,
  ) {
    const readFields = this.fields.reader();
    return this.pluginQueries.withResults(() => this.execution.run(actor, async client => {
      const reader = resolveReader ? await resolveReader(client) : actor;
      const catalog = await this.catalogFor(client, reader, await readFields(client));
      return work(client, catalog, reader, await this.audience(client, reader, catalog));
    }, kind, signal), signal);
  }

  private catalogFor(client: IssueConnection, reader: Actor, catalog: QueryFieldCatalog) {
    return visibleQueryFields(client, this.access, reader, catalog);
  }

  async filterExpander(client: PoolClient, actor: Actor) {
    const catalog = await this.catalogFor(client, actor, await this.fields.reader()(client));
    const reader = await queryReader(client, actor);
    return (query: string) => expandFilterReferences(client, this.access, reader, query, catalog);
  }

  // Rule steps must evaluate TQL against writes already made by the same transaction.
  matchingIssues(client:PoolClient, actor:Actor, q:string, projects:string[]|null, issueId:string|null, limit:number, owner?:Actor, ordered=false, candidates?:readonly string[]) {
    return withTransactionalQueryLocale(client, actor, () =>
      this.transactionalMatches(client, actor, q, projects, issueId, limit, owner, ordered, candidates));
  }

  private async transactionalMatches(client:PoolClient, actor:Actor, q:string, projects:string[]|null, issueId:string|null, limit:number, owner?:Actor, ordered=false, candidates?:readonly string[]) {
    const catalog = await this.catalogFor(client,actor,await this.fields.reader()(client));
    const second=owner && owner.id!==actor.id ? owner : undefined;
    const common=second && intersectReadScopes(visibleIssues(this.access,actor),visibleIssues(this.access,second));
    const projectScope=second && ((action:Action)=>intersectReadScopes(this.access.accessibleProjects(actor,action),
      this.access.accessibleProjects(second,action)));
    const plan = await this.prepared(client,actor,q,catalog,{common,projects:projectScope});
    const values:unknown[] = [...plan.values];
    const predicates = [];
    if (projects) predicates.push('i.project_id=ANY($'+values.push(projects)+'::uuid[])');
    if (issueId) predicates.push('i.id=$'+values.push(issueId));
    if (candidates) predicates.push('i.id=ANY($'+values.push(candidates)+'::uuid[])');
    if (second) {
      const ownerCatalog=await this.catalogFor(client,second,await this.fields.reader()(client));
      const ownerPlan=await this.prepared(client,second,q,ownerCatalog,{common,projects:projectScope,currentUserId:actor.id});
      predicates.push('i.id IN ('+bindQueryScope({sql:ownerPlan.selectMatches('i.id'),values:ownerPlan.values},
        value=>'$'+values.push(value))+')');
    }
    if (ordered) {
      const page=await queryPage<{id:string} & Record<string,unknown>>(this.db,{
        sql:plan.selectOrdered(predicates.join(' AND ')),values,
      },{limit},{keys:plan.order,id:{column:'id',direction:plan.order.at(-1)?.direction}},client);
      return page.items.map(item=>item.id);
    }
    const matches = plan.selectMatches('i.id,i.project_id');
    const {rows} = await client.query<{id:string}>(`SELECT id FROM (${matches}) i
      ${predicates.length?'WHERE '+predicates.join(' AND '):''} ORDER BY id LIMIT $${values.push(limit)}`,values);
    const ids = rows.map(row=>row.id);
    // A full result signals a branch fan-out limit to the caller. Only permitted
    // branches need to compute the TQL sort projections for the selected rows.
    if (ids.length<2 || ids.length===limit) return ids;
    const page = await queryPage<{id:string} & Record<string,unknown>>(this.db,{
      sql:plan.selectOrdered(`i.id=ANY($${plan.values.length+1}::uuid[])`),
      values:[...plan.values,ids],
    },{limit:ids.length},{keys:plan.order,id:{column:'id',direction:plan.order.at(-1)?.direction}},client);
    return page.items.map(item=>item.id);
  }

  private async audience(client: IssueConnection, actor: Actor, catalog: QueryFieldCatalog): Promise<QueryFieldAudience> {
    const allowed = new Set<Action>();
    const actions = new Set([...catalog.values()].flatMap<Action>(field => field.audienceAction ? [field.audienceAction] : []));
    for (const action of actions)
      if (await this.access.can(actor, action, {}, client, 'read')) allowed.add(action);
    return {actorId: actor.id, guest: !!(await queryReader(client, actor)).guest, canRead: action => allowed.has(action)};
  }

  private compile(actor: Actor, q: string, scope: QueryCompilationScope, catalog: QueryFieldCatalog, projectScope: QueryProjectScope,
    audience: QueryFieldAudience, relatedScope?: QueryScope, heap?: boolean, currentUserId = actor.id, joint = false,
    countOnly = false, preferKeyedJoins = false, lookups?: CatalogueLookups, customSortScope?: CustomSortScope) {
    return compileTql(q, scope, actor.id, catalog, projectScope, relatedScope, joint ? undefined : this.access.unreadableLinkedIssues(actor), {
      readGrantScope: (action) => this.access.issueReadGrantScope(actor, action),
      readableParticipants: (memberships, scope) => this.access.issueParticipantMatch(memberships, scope),
    }, audience, heap, currentUserId, actor.guest, false, actor.sessionId, countOnly, preferKeyedJoins, lookups, customSortScope);
  }

  private async prepared(client: PoolClient, actor: Actor, q: string, catalog: QueryFieldCatalog, options: {
    pageFor?: Actor; common?: QueryScope; projects?: QueryProjectScope; currentUserId?: string; audience?: QueryFieldAudience; countOnly?: boolean;
    omitExportBlocked?: boolean; validation?: boolean; resultProjectId?: string;
    dashboardProjects?: Map<string, boolean>; omitOrder?: boolean;
  } = {}) {
    actor = await queryReader(client, actor);
    const reader = actor;
    q = await expandFilterReferences(client, this.access, reader, q, catalog);
    // Counting membership does not need sort projections or the joins a
    // filter can select specifically to produce its requested order.
    if (options.omitOrder) q = q.slice(0, parseTql(q).orderOffset).trimEnd();
    await lockQueryIndexLanguage(client, () => usesQueryIndex(q, catalog));
    const audience = options.audience ?? await this.audience(client, reader, catalog);
    const scopeFor = (heap?:boolean) =>
      queryIssueRows(this.access,reader,heap,options.omitExportBlocked,options.resultProjectId);
    const scope = options.common ?? scopeFor();
    const references = options.resultProjectId ? visibleSearchIssues(this.access,reader) : options.common;
    const projectScope: QueryProjectScope = options.projects ?? ((action) => this.access.accessibleProjects(actor, action));
    const lookups: CatalogueLookups | undefined = options.pageFor || options.countOnly ? new Map() : undefined;
    let customSortScope: CustomSortScope | undefined;
    const compile = (preferKeyedJoins = false) =>
      this.compile(actor, q, scope, catalog, projectScope, audience, references, undefined, options.currentUserId,
        !!options.common, options.countOnly, preferKeyedJoins, lookups, customSortScope);
    let plan = compile();
    if (plan.checks.length) {
      await checkValues(client, projectScope, plan.checks, q, actor, references ?? scope, lookups);
      if (lookups?.size) plan = compile();
    }
    if (!options.validation && plan.customValueLookupProbe) {
      const {sql, values} = plan.customValueLookupProbe;
      const {rows: [size]} = await client.query<{scope: CustomSortScope}>(sql, values);
      customSortScope = size?.scope;
      plan = compile();
    }
    const probe = plan.keyedJoinProbe;
    // Compile both variants together so they see the same backfill state.
    const keyedPlan = probe && (options.pageFor || (options.countOnly && plan.setJoinInCount)) ? compile(true) : undefined;
    if (probe && keyedPlan) {
      if (probe.ordered) await client.query('SET LOCAL enable_sort=off');
      const {rows: [size]} = await client.query<{use_keyed_join: boolean}>(probe.sql, probe.values);
      if (probe.ordered) await client.query('RESET enable_sort');
      if (size?.use_keyed_join) plan = keyedPlan;
    }
    if (!options.validation) await this.pluginQueries.requireCached(client,[plan],reader);
    const dashboardProjects = options.dashboardProjects;
    const heapProject = dashboardProjects ? plan.anchoredProject : plan.heapProject;
    if (heapProject && dashboardProjects) {
      // A dominant project can cover most of the issue heap after a bulk load.
      // Keep bitmap lookups available for independent field and catalogue sets.
      let heap = dashboardProjects?.get(heapProject);
      if (heap === undefined) {
        const {rows: [size]} = await client.query<{heap: boolean}>(
          `SELECT coalesce(max(c.last_number) FILTER (WHERE p.key=$1)>=50000
            AND 2::bigint*max(c.last_number) FILTER (WHERE p.key=$1)>=sum(c.last_number),false) AS heap
           FROM issue_counters c JOIN projects p ON p.id=c.project_id`, [heapProject],
        );
        heap = size?.heap ?? false;
        dashboardProjects?.set(heapProject, heap);
      }
      // Dashboard counts and aggregates keep partial field indexes usable.
      // Only the dominant project equality should lose its rank-index path.
      if (dashboardProjects) return heap
        ? this.compile(actor, q, scope, catalog, projectScope, audience, undefined, true)
        : plan;
    }
    if (!options.pageFor) return plan;
    if (plan.pageSql && plan.heapProject && !plan.matchedSort && !plan.orderedPage && !plan.indexedScalarOrder &&
        (!plan.projectPage || plan.fullLegacyHistory) &&
        !plan.bitmapPage && !plan.indexedPage) {
      // A dominant project can cover most of the issue heap after a bulk load.
      // Keep bitmap lookups available for independent field and catalogue sets.
      const {rows: [size]} = await client.query<{heap: boolean}>(
        `SELECT coalesce(max(c.last_number) FILTER (WHERE c.project_id=target.id)>=50000
          AND 2::bigint*max(c.last_number) FILTER (WHERE c.project_id=target.id)>=sum(c.last_number),false) AS heap
         FROM issue_counters c CROSS JOIN (SELECT project_id AS id FROM project_keys WHERE key=$1) target`, [plan.heapProject],
      );
      const heap = size?.heap ?? false;
      if (plan.fullLegacyHistory) {
        // A broad history aggregate should scan the heap once instead of
        // visiting most heap pages through the partial history index.
        plan = {...plan, denseFallback: heap};
      } else {
        plan = this.compile(actor, q, scopeFor(heap), catalog, projectScope, audience, options.resultProjectId ? references : undefined,
          heap, options.currentUserId, false, options.countOnly, false, lookups, customSortScope);
      }
    }
    if (!options.pageFor) return plan;
    // The expanded query and reader determine the keyset. The SQL plan can change
    // between requests as statistics or the state of a background fill changes.
    const legacyHeapContext = options.resultProjectId ? undefined : () => {
      try {
        // The compatibility endpoints previously signed the SQL of the plain issue scope.
        const legacy = compileTql(q,visibleIssues(this.access,actor),actor.id);
        return legacy.pageSql ?? legacy.sql;
      } catch (error) {
        if (!(error instanceof ApiError) || error.getStatus() !== 400) throw error;
      }
    };
    return {...plan, ...withLegacySearchContexts(searchCursor(q,options.pageFor,actor,plan,options.resultProjectId),
      plan,legacyHeapContext)};
  }

  async validateInTransaction(client:PoolClient,actor:Actor,q:string) {
    return withTransactionalQueryLocale(client, actor, async () => {
      const catalog=await this.catalogFor(client,actor,await this.fields.reader()(client));
      await this.prepared(client,actor,q,catalog,{validation:true});
      return storedQueryBindings(catalog,q);
    });
  }

  async validateWithCatalog(client: PoolClient, actor: Actor, catalog: QueryFieldCatalog, q: string) {
    await withTransactionalQueryLocale(client, actor, () => this.prepared(client, actor, q, catalog,{validation:true}));
  }

  async referenceData(actor: Actor, projectIds: readonly string[] | undefined, signal?: AbortSignal) {
    return this.timed(actor, async (client, catalog) => {
      if (projectIds?.length) {
        const allowed = this.access.accessibleProjects(actor, 'issue.view');
        const {rows} = await client.query<{id: string}>(
          'SELECT id FROM (' + allowed.sql + ') allowed WHERE id=ANY($' + (allowed.values.length + 1) + '::uuid[])',
          [...allowed.values, projectIds],
        );
        const projects = new Set(rows.map(({id}) => id));
        catalog = projectPluginQueryFunctions(catalog,projects);
        catalog = new Map([...catalog].filter(([, field]) => !field.forProjects ||
          (projects.size > 0 && !!field.forProjects(projects))));
      }
      const language = queryLanguage() ?? 'en';
      const {rows: [localized]} = await client.query<{labels: Record<string, string>}>(
        'SELECT localization_field_labels($1) AS labels', [language]);
      const labels = new Map([...catalog.values()].flatMap(field => {
        if (field.quoted || field.label) return [];
        const key = systemFieldAlias[field.name] ?? 'fields.' + field.name;
        const label = localized?.labels[key] ?? localizationText(language, key);
        return label ? [[field.name, label] as const] : [];
      }));
      return {catalog, labels, functions: availableFunctions(catalog)};
    }, 'interactive', signal);
  }

  async validate(actor: Actor, q: string | undefined, signal?: AbortSignal, columns?: QueryColumn[]) {
    return this.timed(actor, async (client, catalog, reader, audience) => {
      if (columns) this.projectColumns(reader, columns, catalog, [], audience);
      if (q !== undefined) await this.prepared(client, reader, q, catalog, {audience,validation:true});
      return storedQueryBindings(catalog,q,columns);
    }, 'interactive', signal);
  }

  validateGenerated(actor: Actor, query: string) {
    const ast = parseTql(query);
    return this.timed(actor, async (client, catalog, reader, audience) => {
      await this.prepared(client, reader, query, catalog, {audience});
      await validateGeneratedJqlReferences(client, this.access, reader, query, ast, catalog);
    });
  }

  projectColumns<Name extends string>(actor: Actor, columns: readonly Name[], catalog: QueryFieldCatalog, values: unknown[], audience: QueryFieldAudience,
    pageIssueIds?: string) {
    const scopes = new Map<Action, string>();
    const bind = (value: unknown) => '$' + values.push(value);
    let projectionActor: string | undefined;
    let issueScope: string | undefined;
    const relations = new Map<string, string>();
    const grants = new Map<Action,string>();
    const resolved = resolveIssueColumns(columns, catalog, action => {
      const cached = scopes.get(action);
      if (cached) return cached;
      const scope = bindQueryScope(this.access.accessibleProjects(actor, action), bind);
      scopes.set(action, scope);
      return scope;
    }, {
      withRelation(name, definition) {
        if (!relations.has(name)) relations.set(name, definition());
        return name;
      },
      pageIssueIds,
      audience,
      actorId: () => projectionActor ??= bind(actor.id),
      issueReadGrants: action => {
        const cached=grants.get(action);
        if (cached) return cached;
        const name='query_projection_grants_'+relations.size;
        const scope=this.access.issueReadGrantScope(actor,action);
        relations.set(name,bindQueryScope(scope,bind));
        grants.set(action,name);
        return name;
      },
      visibleIssues: () => issueScope ??= bindQueryScope(visibleIssues(this.access, actor), bind),
    });
    return {columns: resolved, relations};
  }

  // Resolve configured columns against the reader and hydrate only the already selected issue IDs.
  async projectIssueFields(
    client: IssueConnection, actor: Actor, ids: readonly string[], requested: readonly QueryColumn[],
  ) {
    const needsRegistry = requested.some(name => !queryExportColumn.safeParse(name).success);
    const catalog = needsRegistry
      ? await this.catalogFor(client, actor, await this.fields.reader()(client))
      : staticQueryFields();
    const columns = requested.filter(name => queryExportColumn.safeParse(name).success || queryFieldAt(catalog, name, false)?.column);
    const dates = new Map<QueryColumn, 'day' | 'time'>();
    if (!columns.length) return {rows: [], columns, dates};

    const scope = visibleIssues(this.access, actor);
    const values: unknown[] = [ids, ...scope.values];
    const readable = scope.sql.replace(/\$(\d+)/g, (_, parameter: string) => '$' + (Number(parameter) + 1));
    const source = `SELECT v.id,v.title FROM (${readable}) v WHERE v.id=ANY($1::uuid[])`;
    const audience = needsRegistry ? await this.audience(client, actor, catalog)
      : {actorId: actor.id, guest: !!actor.guest, canRead: () => false};
    const projection = this.projectColumns(actor, columns, catalog, values, audience, '$1');
    for (const {name, date} of projection.columns) if (date) dates.set(name as QueryColumn, date);
    const {rows} = await client.query<{id: string} & Partial<Record<QueryColumn, QueryCell | Date>>>(
      selectProjection(projection.columns, source, true, projection.relations, actor.language), values,
    );
    return {rows, columns, dates};
  }

  private async readPage(client: PoolClient, plan: Plan, page: RequestPage,
    projection?: ReturnType<QueryService['projectColumns']> & {values: unknown[]}, includeTotal = false,
    review?: (items:QueryIssue[]) => Promise<QueryIssue[]>,
  ) {
    const {rows,hydrate} = await readPlanPage(this.db,client,plan,page,includeTotal);
    const hydrated = await hydrateSearchPage(client,plan.textHits,rows.items,plan.readerId,hydrate,Boolean(plan.guestId));
    const selected = review ? await review(hydrated) : hydrated;
    const cells = new Map<string, Partial<Record<QueryColumn, QueryCell>>>();
    if (projection && selected.length) {
      const details = projection.columns.filter(({name}) => name !== 'key' && name !== 'title');
      if (details.length) {
        const source = 'SELECT unnest($1::uuid[]) AS id';
        const {rows} = await client.query<{id: string} & Partial<Record<QueryColumn, QueryCell>>>(
          selectProjection(details, source, true, projection.relations), [selected.map(({id}) => id), ...projection.values.slice(1)],
        );
        for (const {id, ...values} of rows) cells.set(id, values);
      }
    }
    const items = selected.map(({ id, key, title, projectId, highlight }) => ({
      id,
      key,
      title,
      projectId,
      highlight,
      ...(projection && {values: {
        ...cells.get(id),
        ...(page.columns?.includes('key') && {key}),
        ...(page.columns?.includes('title') && {title}),
      }}),
    }));
    return {result: {...rows, items}, matched: rows.items[0]?.matched};
  }

  matchSnapshot<T>(
    actor: Actor,
    work: (client: PoolClient, prepare: (q: string, reader?: Actor, options?: {page?:boolean;resultProjectId?:string}) => Promise<Plan>,
      bindings: (q: string) => StoredQueryBinding[]) => Promise<T>,
    signal?: AbortSignal,
    workloadOrReader: Exclude<QueryWorkload, 'export'> | ResolveReader = 'interactive',
  ) {
    const workload = typeof workloadOrReader === 'function' ? 'interactive' : workloadOrReader;
    const resolveReader = typeof workloadOrReader === 'function' ? workloadOrReader : undefined;
    return this.timed(actor, (client, catalog, viewer, audience) => {
      const dashboardProjects = workload !== 'interactive' ? new Map<string, boolean>() : undefined;
      return work(client, (q, reader = viewer, options) => this.prepared(client, reader, q, catalog, {
        audience: reader === viewer ? audience : undefined, dashboardProjects,
        pageFor:options?.page ? actor : undefined,resultProjectId:options?.resultProjectId, omitOrder: workload === 'gadget-count',
      }), q => storedQueryBindings(catalog,q));
    }, workload, signal, resolveReader);
  }

  private restrictedScope(actor: Actor, issueIds: readonly string[], includeDeleted: boolean): QueryScope {
    const visible = visibleIssues(this.access, actor, includeDeleted);
    return {
      sql: `SELECT * FROM (${visible.sql}) v WHERE id=ANY($${visible.values.length + 1}::uuid[])`,
      values: [...visible.values, issueIds],
    };
  }

  filterIssueSnapshot<T>(
    actor: Actor,
    q: string,
    issueIds: readonly string[],
    includeDeleted: boolean,
    read: (client: PoolClient, matches: {sql: string; values: readonly unknown[]}) => Promise<T>,
    signal?: AbortSignal,
  ) {
    const scope = this.restrictedScope(actor, issueIds, includeDeleted);
    const projects: QueryProjectScope = (action) => this.access.accessibleProjects(actor, action);
    return this.timed(actor, async (client, catalog, reader, audience) => {
      const expanded = await expandFilterReferences(client, this.access, reader, q, catalog);
      const plan = this.compile(await queryReader(client, reader), expanded, scope, catalog, projects, audience, visibleIssues(this.access, reader));
      await this.pluginQueries.requireCached(client,[plan],reader);
      return read(client, {sql: plan.selectMatches('i.*'), values: plan.values});
    }, 'interactive', signal);
  }

  // A move tombstone only contains historical identity. Filters that need
  // other fields cannot safely be evaluated using the destination's current data.
  matchHistoricalIssueReferences(actor: Actor, q: string, scope: {sql:string; values:readonly unknown[]}) {
    const {where, orderOffset} = parseTql(q);
    function supported(expression?: Expression): boolean {
      if (!expression) return true;
      if (expression.kind === 'not') return supported(expression.child);
      if (expression.kind !== 'predicate') return expression.children.every(supported);
      return ['project','key','issue'].includes(expression.field.text.toLowerCase())
        && expression.operator !== 'WAS' && expression.operator !== 'CHANGED';
    }
    if (!supported(where)) return null;
    const plan = compileTql(q.slice(0,orderOffset),scope,actor.id,undefined,undefined,
      undefined,undefined,undefined,undefined,undefined,undefined,false,true);
    return {sql:plan.selectMatches('i.*'),values:plan.values};
  }

  matchIssues(actor: Actor, issueIds: readonly string[], queries: readonly string[], signal?: AbortSignal) {
    const scope = this.restrictedScope(actor, issueIds, false);
    const projects: QueryProjectScope = (action) => this.access.accessibleProjects(actor, action);
    return this.timed(actor, async (client, catalog, reader, audience) => {
      const matches: {matchedIssues: string[]; errors: string[]}[] = [];
      for (const query of queries) {
        try {
          const expanded = await expandFilterReferences(client, this.access, reader, query, catalog);
          const plan = this.compile(await queryReader(client, reader), expanded, scope, catalog, projects, audience,
            visibleIssues(this.access, reader));
          if (plan.checks.length) await checkValues(client, projects, plan.checks, expanded, actor, scope);
          await this.pluginQueries.requireCached(client,[plan],reader);
          const {rows} = await client.query<{id: string}>(
            `SELECT DISTINCT id FROM (${plan.selectMatches('i.id')}) m`, [...plan.values],
          );
          matches.push({matchedIssues: rows.map(({id}) => id), errors: []});
        } catch (error) {
          if (error instanceof MissingPluginQueryResult) throw error;
          matches.push({matchedIssues: [], errors: [searchError(error).message]});
        }
      }
      return {matches};
    }, 'interactive', signal);
  }

  boardFilterSnapshot<T>(
    actor: Actor,
    projectId: string | null,
    definition: readonly string[] | ((client: PoolClient) => Promise<{
      queries: readonly string[]; reader: Actor; rules?: readonly string[];
    }>),
    work: (client: PoolClient, bindRows: BoardFilterRows, rule: BoardRulePredicate) => Promise<T>,
    signal?: AbortSignal,
  ) {
    return this.timed(actor, async (client, catalog, viewer, audience) => {
      const {queries, reader, rules} = typeof definition === 'function' ? await definition(client)
        : {queries: definition, reader: actor, rules: undefined};
      const boardReader = await queryReader(client, reader);
      const readerAudience = reader === viewer ? audience : await this.audience(client, boardReader, catalog);
      const plans = new Map<string, Plan>();
      if (rules?.length) {
        // Presentation rules act as the viewing user even when a saved board
        // filter grants delegated access to project configuration.
        const ruleReader = await queryReader(client, viewer);
        const visible = visibleIssues(this.access, ruleReader);
        const scope = projectId ? {
          sql: `SELECT * FROM (${visible.sql}) v WHERE project_id=$${visible.values.length + 1}`,
          values: [...visible.values, projectId],
        } : visible;
        const projects: QueryProjectScope = action => this.access.accessibleProjects(ruleReader, action);
        for (const rule of new Set(rules)) {
          try {
            const expanded = await expandFilterReferences(client, this.access, ruleReader, rule, catalog);
            plans.set(rule, this.compile(ruleReader, expanded, scope, catalog, projects, audience, visible));
          } catch (error) {
            // Saving validates rules for the editor. A viewer can lack access
            // to a referenced filter or field, and access can change later.
            // Treat only unavailable or invalid rules as nonmatching.
            if (!(error instanceof ApiError && error.getStatus() === 404)) searchError(error);
          }
        }
      }
      const predicate: BoardRulePredicate = (q, push, candidateTable) => {
        const plan = plans.get(q);
        if (!plan) return 'FALSE';
        if (plan.rowPredicate) {
          // A match plan's base visibility can reserve parameters which a
          // direct predicate doesn't need. Bind only the slots it references.
          const params = new Map<number, string>();
          return plan.rowPredicate.replace(/\$(\d+)/g, (_, index: string) => {
            const at = Number(index);
            const existing = params.get(at);
            if (existing) return existing;
            const param = push(plan.values[at - 1]);
            params.set(at, param);
            return param;
          });
        }
        const sql = candidateTable ? plan.selectCandidateMatches('i.id', candidateTable) : plan.selectMatches('i.id');
        return 'i.id IN (' + bindQueryScope({sql, values: plan.values}, push) + ')';
      };
      return work(client, await this.boardRows(client, boardReader, projectId, queries, catalog, readerAudience), predicate);
    }, 'interactive', signal);
  }

  async boardProjectScope(client: PoolClient, actor: Actor, q: string, publishedProject?: string | null) {
    return withTransactionalQueryLocale(client, actor, async () => {
      const catalog = await this.catalogFor(client, actor, await this.fields.reader()(client));
      const visible = visibleIssues(this.access, actor);
      const expanded = await expandFilterReferences(client, this.access, actor, q, catalog);
      await lockQueryIndexLanguage(client, () => usesQueryIndex(expanded, catalog));
      const plan = this.compile(actor, expanded, visible, catalog, action => this.access.accessibleProjects(actor, action),
        await this.audience(client, actor, catalog));
      return plan.selectProjects({
        sql: 'SELECT id FROM projects WHERE NOT archived' + (publishedProject ? ' AND id=$1' : ''),
        values: publishedProject ? [publishedProject] : [],
      });
    });
  }

  async boardFilterRows(
    client: PoolClient, actor: Actor, projectId: string | null, queries: readonly string[],
    ids?: readonly string[], currentUserId?: string,
  ) {
    const prepareRows = async () => {
      const catalog = await this.catalogFor(client, actor, await this.fields.reader()(client));
      const reader = await queryReader(client, actor);
      return this.boardRows(client, reader, projectId, queries, catalog, await this.audience(client, reader, catalog), ids, currentUserId);
    };
    return queries.length ? withTransactionalQueryLocale(client, actor, prepareRows) : prepareRows();
  }
  async projectBoardCounts(client: IssueConnection, actor: Actor, projectId: string, bind: BindValue, toolbar: BoardCountToolbar) {
    const axes = boardCountAxes([], staticQueryFields(), toolbar, actor.id, actor.id);
    if (axes) return boardCountRows(this.access, client, actor, {sql: 'SELECT $1::uuid AS id', values: [projectId]}, axes, bind);
  }
  private async boardRows(client: PoolClient, actor: Actor, projectId: string | null, queries: readonly string[], catalog: QueryFieldCatalog,
    audience: QueryFieldAudience, ids?: readonly string[], currentUserId?: string,
  ) {
    const expanded: string[] = [];
    for (const q of queries) expanded.push(await expandFilterReferences(client, this.access, actor, q, catalog));
    await lockQueryIndexLanguage(client, () => expanded.some(q => usesQueryIndex(q, catalog)));
    const visible = visibleIssues(this.access, actor);
    const values: unknown[] = [...visible.values];
    const project = projectId && '$' + values.push(projectId);
    const issueIds = ids && '$' + values.push(ids) + '::uuid[]';
    // The compact visible rows share the policy parameters of the issue heap source.
    const compactRows = visibleDocumentIssueRows(this.access, actor);
    const scope = {sql: projectBoardIssueRows(visible,project,issueIds),values,
      documentIssueSql: compactRows && projectBoardIssueRows(compactRows,project,issueIds)};
    const projects: QueryProjectScope = action => this.access.accessibleProjects(actor, action);
    const compile = bindQueryLocale((input: QueryCompilationScope) =>
      expanded.map(q => this.compile(actor, q, input, catalog, projects, audience, visible, undefined, currentUserId)));
    const plans = compile(scope);
    await this.pluginQueries.requireCached(client, plans,actor);
    const candidateProjects = (bind:BindValue) => boardCandidateProjects(projectId,visible,plans,bind);
    const rows: BoardFilterRows = Object.assign(
      (bind: BindValue, compact = false) => renderBoardRows(scope, plans, bind, compact), {
      textCandidateIds: boardTextCandidateIds(client,plans,visible,!!actor.guest),
      matchingIds: (bind: BindValue, ids: string | readonly string[], compact = false) => {
        const input = boardScopeForIds(scope,ids,(slice,compact) => {
          const scoped = typeof ids !== 'string' && boardRowsForCandidateIds(compact && compactRows || visible,slice);
          return projectBoardIssueRows(scoped || visibleIssueSet(this.access,actor,slice,compact),project,issueIds);
        });
        return renderBoardRows(input, compile(input), bind, compact);
      },
    });
    if (!ids && expanded.length) {
      rows.summarize = bindQueryLocale(async (bind: BindValue, toolbar: BoardCountToolbar) => {
        const parsed = expanded.map(parseTql);
        const axes = boardCountAxes(parsed.map(({where}) => where), catalog, toolbar, actor.id, currentUserId ?? actor.id);
        if (!axes) return;
        const values: unknown[] = [];
        const param = (value: unknown) => '$' + values.push(value);
        const candidateSql = candidateProjects(param);
        const countValues: unknown[] = [];
        const summary = await boardCountRows(this.access, client, actor, {sql: candidateSql, values},
          axes, value => '$' + countValues.push(value));
        if (!summary) return;
        const source = expanded.map((q, index) => q.slice(0, parsed[index]!.orderOffset).trim())
          .filter(Boolean).map(q => '(' + q + ')').join(' AND ');
        const plan = this.compile(actor, source, {sql:summary.sql, values:countValues}, catalog, projects,
          audience, undefined, undefined, currentUserId);
        return {...summary,sql:bindQueryScope({sql:plan.selectMatches('i.*'),values:plan.values},bind)};
      });
    }
    return rows;
  }

  blockedExportProjects(shared = false) {
    const exports = "SELECT policy_blocked_projects('export') AS id";
    return shared ? exports + " UNION SELECT policy_blocked_projects('publicLinks') AS id" : exports;
  }

  async exportPolicy(client: PoolClient, reader: Actor, plan: Plan, shared = false): Promise<QueryExportPolicy> {
    const scope = plan.selectProjects(this.access.accessibleProjects(reader, 'issue.view'));
    const blocked = this.blockedExportProjects(shared);
    const {rows: [projects]} = await client.query<QueryExportPolicy>(`
      WITH blocked AS MATERIALIZED (${blocked}),
           candidates AS MATERIALIZED (${scope.sql})
      SELECT CASE WHEN NOT EXISTS (SELECT FROM blocked)
                    OR NOT EXISTS (SELECT FROM candidates JOIN blocked USING (id)) THEN 'full'
                  WHEN NOT EXISTS (SELECT FROM candidates WHERE id NOT IN (SELECT id FROM blocked)) THEN 'blocked'
                  ELSE 'partial' END AS scope`, scope.values);
    if (projects!.scope !== 'partial') return projects!;

    // Issue-level visibility and TQL predicates can reduce a mixed set of projects to just one side.
    const {rows: [matches]} = await client.query<QueryExportPolicy>(`
      WITH blocked AS MATERIALIZED (${blocked}),
           matches AS NOT MATERIALIZED (${plan.selectMatches('i.project_id')})
      SELECT CASE WHEN NOT EXISTS (SELECT FROM matches WHERE project_id IN (SELECT id FROM blocked)) THEN 'full'
                  WHEN NOT EXISTS (SELECT FROM matches WHERE project_id NOT IN (SELECT id FROM blocked)) THEN 'blocked'
                  ELSE 'partial' END AS scope`, plan.values);
    return matches!;
  }

  exportSnapshot<T>(
    actor: Actor,
    q: string | ((client: PoolClient, reader: Actor) => string | Promise<string>),
    write: (client: PoolClient, plan: Plan, catalog: QueryFieldCatalog, reader: Actor, audience: QueryFieldAudience) => Promise<T>,
    signal?: AbortSignal,
    resolveReader?: ResolveReader,
  ) {
    return this.timed(actor, (client, catalog, reader, audience) =>
      this.applyExportPlan(client, catalog, reader, audience, q, write), 'export', signal, resolveReader);
  }

  readExportSnapshot<T>(actor: Actor, signal: AbortSignal, read: (client: PoolClient) => Promise<T>) {
    return this.execution.run(actor, read, 'export', signal);
  }

  async exportOnClient<T>(
    client: PoolClient, actor: Actor,
    work: (client: PoolClient, catalog: QueryFieldCatalog, reader: Actor, audience: QueryFieldAudience) => Promise<T>,
    resolveReader?: ResolveReader,
  ) {
    const reader = resolveReader ? await resolveReader(client) : actor;
    const catalog = await this.catalogFor(client, reader, await this.fields.reader()(client));
    return work(client, catalog, reader, await this.audience(client, reader, catalog));
  }

  planExportOnClient<T>(
    client: PoolClient, actor: Actor, q: string | ((client: PoolClient, reader: Actor) => string | Promise<string>),
    write: (client: PoolClient, plan: Plan, catalog: QueryFieldCatalog, reader: Actor, audience: QueryFieldAudience) => Promise<T>,
    resolveReader?: ResolveReader,
  ) {
    return this.exportOnClient(client, actor, (connection, catalog, reader, audience) =>
      this.applyExportPlan(connection, catalog, reader, audience, q, write), resolveReader);
  }

  private async applyExportPlan<T>(
    client: PoolClient, catalog: QueryFieldCatalog, reader: Actor, audience: QueryFieldAudience,
    q: string | ((client: PoolClient, reader: Actor) => string | Promise<string>),
    write: (client: PoolClient, plan: Plan, catalog: QueryFieldCatalog, reader: Actor, audience: QueryFieldAudience) => Promise<T>,
  ) {
    const source = typeof q === 'string' ? q : await q(client, reader);
    const plan = await this.prepared(client, reader, source, catalog, {audience});
    return write(client, plan, catalog, reader, audience);
  }

  rows(actor: Actor, page: RequestPage, signal?: AbortSignal) {
    return this.timed(actor, async (client, catalog, reader, audience) => {
      const plan = await this.prepared(client, reader, page.q, catalog, {pageFor: actor, audience});
      return (await this.readPage(client,plan,await compatibilityPage(this.db,client,reader,page,false))).result;
    }, 'interactive', signal);
  }

  cursorKeys(actor:Actor, page:RequestPage, withTotal:boolean, signal?:AbortSignal, skip = 0) {
    return this.timed(actor,async (client,catalog,reader,audience)=>{
      const plan = await this.prepared(client,reader,page.q,catalog,{pageFor:actor,audience});
      const requested = await compatibilityPage(this.db,client,reader,page,withTotal);
      const window = requested.cursor ? requested : {...requested,legacySkip:requested.legacySkip ?? (skip || undefined)};
      const {rows} = await readPlanPage(this.db,client,plan,window,withTotal && !!plan.updatedPageWithCount);
      const count = withTotal
        ? rows.items[0]?.matched ?? (!window.cursor && !window.legacySkip && !rows.nextCursor
          ? rows.items.length : await readPlanCount(client,plan))
        : undefined;
      return {ids:rows.items.map(({id})=>id),nextCursor:rows.nextCursor,count};
    },'interactive',signal);
  }

  count(actor: Actor, q: string, signal?: AbortSignal) {
    return this.timed(actor, async (client, catalog, reader, audience) => {
      const plan = await this.prepared(client, reader, q, catalog, {audience, countOnly: true});
      return { count: await readPlanCount(client, plan) };
    }, 'interactive', signal);
  }

  page(actor: Actor, page: RequestPage, signal?: AbortSignal, resolveReader?: ResolveReader) {
    return this.timed(actor, async (client, catalog, reader, audience) => {
      const values: unknown[] = [null]; // Reserve the first parameter for the page's issue IDs.
      const columns = page.columns && this.projectColumns(reader, page.columns, catalog, values, audience, '$1');
      const plan = await this.prepared(client, reader, page.q, catalog, {pageFor: actor, audience});
      const requested = await compatibilityPage(this.db,client,reader,page,true);
      const {result, matched} = await this.readPage(client, plan, requested, columns && {...columns, values}, true);
      const count = matched ?? (!page.cursor && !result.nextCursor ? result.items.length : await readPlanCount(client, plan));
      return { ...result, count };
    }, 'interactive', signal, resolveReader);
  }

  // A digest crosses the application boundary. Lock the selected issues, then
  // recheck visibility and project export policy before reading their fields.
  async subscriptionPage(client:PoolClient, actor:Actor, q:string, columns:QueryColumn[]) {
    const catalog = await this.catalogFor(client,actor,await this.fields.reader()(client));
    const audience = await this.audience(client,actor,catalog);
    const allowed = columns.filter(column => queryExportColumn.safeParse(column).success || queryFieldAt(catalog,column,false)?.column);
    const admitted: QueryColumn[] = allowed.length ? allowed : ['key','title'];
    const values:unknown[] = [null];
    const projection = this.projectColumns(actor,admitted,catalog,values,audience,'$1');
    const plan = await this.prepared(client,actor,q,catalog,{pageFor:actor,audience,omitExportBlocked:true});
    // The digest only includes the first page. Avoid counting every visible match.
    const digestPlan = {...plan,countPageMatches:false};
    const {result} = await this.readPage(client,digestPlan,{q,limit:200,columns:admitted},{...projection,values},false,
      items => lockSubscriptionIssues(this.access,client,actor,items));
    return {
      items:result.items,
      columns:projection.columns.map(({name,date}) => ({name,date,label:queryFieldAt(catalog,name,false)?.label})),
    };
  }

  global(actor: Actor, text: string, signal?: AbortSignal) {
    return this.execution.run(
      actor,
      (client) => globalSearch(client, visibleSearchIssues(this.access, actor), text, actor.id, actor.guest),
      'interactive',
      signal,
    );
  }

  async suggestions(
    actor: Actor,
    fieldName: string | undefined,
    prefix: string,
    page: Omit<RequestPage, 'q'>,
    signal?: AbortSignal,
    quoted?: boolean,
    q?: string,
    matchAnywhere = false,
  ) {
    return this.timed(actor, async (client, catalog, reader, audience) => {
      if (q !== undefined) {
        return {columnSortNames: await this.columnSortNames(client, reader, catalog, q, audience)};
      }
      if (!fieldName) {
        const fields = [...catalog.values()].filter((f) => !f.quoted || !f.closed).map((f) => ({
          name: f.name,
          operators: queryFieldOperators(f),
          ...(f.completionFunctions && {completionFunctions: f.completionFunctions}),
          ...(f.label && { label: f.label }),
          ...(f.functions && { functions: f.functions }),
          ...(f.column?.date && { columnDate: f.column.date }),
          ...(f.column?.projectKey && { columnProject: f.column.projectKey }),
          kind: f.kind,
          quoted: f.quoted ?? false,
        }));
        if (!catalog.has('sprint')) fields.push({name:'sprint', operators:['IN','NOT IN'], kind:'string', quoted:false});
        return { fields, functions: availableFunctions(catalog) };
      }
      const f = queryFieldAt(catalog, fieldName, quoted);
      if (!f)
        invalid(
          fieldName,
          0,
          fieldName.toLowerCase() === 'sprint' ? 'sprintUnavailable' : 'unknownField',
          fieldName,
        );
      return this.fieldSuggestions(client, actor, f, prefix, page, matchAnywhere, audience);
    }, 'interactive', signal);
  }

  async fieldSuggestions(client: PoolClient, actor: Actor, f: Field & {name:string},
    prefix: string, page: Omit<RequestPage,'q'>, matchAnywhere = false, audience?: QueryFieldAudience,
  ) {
    const noSuggestions = f.kind === 'search' || f.kind === 'date' || f.kind === 'number';
    if (f.suggestions === false || noSuggestions && !f.suggestions) return { values: [], nextCursor: null };
    const scope = visibleIssues(this.access, actor);
    const values: unknown[] = [...scope.values];
    const matches = (value: string, parameter: string) => matchAnywhere
      ? `strpos(lower(${value}),lower(${parameter}::text))>0`
      : `starts_with(lower(${value}),lower(${parameter}::text))`;
    if (f.suggestions) {
      const fieldAudience = audience ?? await this.audience(client, actor, new Map([[f.name, f]]));
      const param = '$' + values.push(prefix);
      let viewer: string | undefined;
      const guestScope = actor.guest || demoMode() ? (person: string) => {
        viewer ??= '$' + values.push(actor.id);
        return guestDirectoryFilter(viewer, person);
      } : undefined;
      const suggestions = typeof f.suggestions === 'string' ? f.suggestions : f.suggestions(
        (action) => bindQueryScope(this.access.accessibleProjects(actor, action), (value) => '$' + values.push(value)),
        {guestScope, actorId: () => viewer ??= '$' + values.push(actor.id), audience: fieldAudience},
      );
      const sql = `WITH visible AS NOT MATERIALIZED (${scope.sql})
        SELECT DISTINCT choice.value,choice.label FROM (${suggestions}) choice
        WHERE ${matches('choice.label', param)}`;
      const result = await queryPage<{ value: string; label: string }>(
        this.db, { sql, values }, page, { keys: [{ column: 'label' }], id: { column: 'value' } }, client,
      );
      return { values: result.items.map(({ label }) => label), options: result.items, nextCursor: result.nextCursor };
    }
    const status = f.name === 'status' && !f.quoted;
    const label = f.kind === 'labels' ? 'label' : status ? constantText('s', localeSql(queryLanguage())) : f.expression;
    const from =
      ' FROM visible i JOIN projects p ON p.id=i.project_id ' +
      (f.join ?? '') +
      (f.kind === 'labels' ? ' CROSS JOIN LATERAL unnest(' + f.expression + ') label' : '');
    const related = f.relatedIssues ? ', related_visible AS NOT MATERIALIZED (SELECT * FROM visible)' : '';
    const param = '$' + values.push(prefix);
    const person = new Map([['assignee', 'a'], ['reporter', 'u'], ['creator', 'creator']]).get(f.name);
    const guestPeople = person && (actor.guest || demoMode()) ? 'AND ' + guestDirectoryFilter('$' + values.push(actor.id), person + '.id') : '';
    if (person) {
      const sql = `WITH visible AS NOT MATERIALIZED (${scope.sql})${related}
        SELECT DISTINCT ${person}.id::text AS value,${label} AS label ${from}
        WHERE ${matches(label, param)} AND ${registeredPerson(person)} ${guestPeople}`;
      const result = await queryPage<{value:string;label:string}>(this.db, {sql,values}, page,
        {keys: [{column:'label'}],id:{column:'value'}}, client);
      return {values:[...new Set(result.items.map(({label}) => label))],options:result.items,nextCursor:result.nextCursor};
    }
    if (status) {
      const sql = `WITH visible AS NOT MATERIALIZED (${scope.sql})
        SELECT DISTINCT s.name AS value,${label} AS label ${from} WHERE ${matches(label, param)}`;
      const result = await queryPage<{value: string; label: string}>(
        this.db, {sql, values}, page, {keys: [{column: 'label'}], id: {column: 'value'}}, client,
      );
      return {values: result.items.map(({label}) => label), options: result.items, nextCursor: result.nextCursor};
    }
    const sql = `WITH visible AS NOT MATERIALIZED (${scope.sql})${related}
      SELECT DISTINCT ${label} AS value ${from}
      WHERE ${label} IS NOT NULL AND ${matches(label, param)}`;
    const result = await queryPage<{ value: string }>(
      this.db,
      { sql, values },
      page,
      { keys: [], id: { column: 'value' } },
      client,
    );
    return { values: result.items.map((item) => item.value), nextCursor: result.nextCursor };
  }

  private async columnSortNames(client: PoolClient, actor: Actor, catalog: QueryFieldCatalog, q: string, audience: QueryFieldAudience) {
    const plan = await this.prepared(client, actor, q, catalog, {audience,validation:true});
    const fields = [...catalog.values()];
    const ambiguous = fields.some((field) => field.quoted && field.forProjects && !field.column);
    const types = new Map<string, Set<string>>();
    if (ambiguous && q) {
      const scope = plan.selectProjects(this.access.accessibleProjects(actor, 'issue.view'), true);
      const {rows} = await client.query<{id: string; type_id: string}>(scope.sql, [...scope.values]);
      for (const {id, type_id} of rows) {
        const project = types.get(id) ?? new Set<string>();
        project.add(type_id);
        types.set(id, project);
      }
    }
    const projects = new Set(types.keys());
    const uniqueInContext = new Set(fields.filter((field) =>
      field.quoted && !field.column && field.forProjects?.(projects, types)?.column,
    ));
    return Object.fromEntries(fields.flatMap((field) => {
      if (!field.label || !field.name.startsWith('cf[')) return [];
      const alias = queryFieldAt(catalog, field.label, true);
      if (!alias?.quoted) return [];
      if (alias.column || (
        uniqueInContext.has(alias) && field.forProjects?.(projects, types)
      )) return [[field.name, field.label]];
      return [];
    }));
  }
}
