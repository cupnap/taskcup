import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {parseQueryFieldPath, type Action, type TqlReason} from '@taskcup/shared';
import { backfillReady, EventBus } from '../../core';
import {constantNameMatches, constantText, localeSql} from '../../core/issue-constant-text';
import { invalid, queryLanguage } from './errors';
import type { Comparison, Operand, Token } from './parser';
import { querySetting } from './settings';
import {securityLevelField, type SecurityLevelSubset} from './security-level';
import { projectAndStatusFields } from './project-and-status-fields';
import { issueSubstringsBackfill } from './history-backfill';
import {hasSearchTrigram} from './fulltext';
import {legacySearchPending} from './document-backfill';
import {inactiveUsers, issueKeyFunctions, projectFunctions, typeFunctions} from './issue-and-project-functions';
import {hierarchyCompletionFunctions, hierarchySetFunctions, parentKeyJoin} from './hierarchy-fields';

export {hierarchyCompletionFunctions, hierarchySetFunctions, parentKeyJoin, parentKeyLookup, parentKeyRows} from './hierarchy-fields';

export type QueryScope = { sql: string; values: readonly unknown[] };
export type QueryProjectScope = (action: Action) => QueryScope & {idsSql?: string};
export type QueryIssuePermissions = {
  readGrantScope: (action: Action) => QueryScope;
  readableParticipants: (memberships: string, scope?: {projectId: string; name: string}) => {sql?: string; match: string};
};
type QueryFieldBinding = (value: string | readonly string[], type: 'text' | 'text[]') => string;
type FieldPath = NonNullable<ReturnType<typeof parseQueryFieldPath>>;
type QueryFieldPathProvider = (path: FieldPath, bind: QueryFieldBinding) => Field | undefined;
export type PluginQueryCall = {installation:string;version:string;key:string;name:string;args:string[];precomputedOnly?:boolean};
export const pluginQueryCallKey = ({installation,version,key,args}:PluginQueryCall) =>
  JSON.stringify([installation,version,key,args]);
type SetFunctionContext = Pick<QueryFieldPredicate,
  'actorId' | 'bind' | 'seedCandidates' | 'invalid' | 'allowedProjects' | 'visiblePeer' | 'checkValue' | 'date'
> & {currentUserId: string; projectId: string; lookup: (sql: string) => string; pluginCall: (call:PluginQueryCall) => void};
export type QuerySetFunction = (operand: Operand & {args: Token[]}, context: SetFunctionContext) => string;
export type QuerySetFunctionDefinition = {
  withArguments: QuerySetFunction;
  suggestion?: string;
  operators?: readonly Comparison[];
  relatedIssues?: boolean;
  compactRows?: boolean;
  indexedLookups?: boolean;
  appProjects?: readonly string[] | null;
};
export type QueryFieldAudience = {
  actorId: string;
  guest: boolean;
  canRead: (action: Action) => boolean;
};
type BoundProjectScope = (action: Action, projectId?: string) => string;
export type QueryRelations = {
  withRelation: (name: string, definition: () => string) => string;
  pageIssueIds?: string;
};
export type QueryFieldContext = QueryRelations & {
  actorId: () => string;
  issueReadGrants?: (action: Action) => string;
  visibleIssues: () => string;
  audience: QueryFieldAudience;
};
type ScopedExpression = (allowedProjects: BoundProjectScope, context: QueryFieldContext) => string;
// A registered sort relation returns at most one row per issue_id.
export type QuerySetSort = {relation: string; column: string};
export type QueryMatchedSort = {matched: string};
export type QueryMatchedValues = {issueIds: string; rows: (sql: string) => string};
type RelatedIssueVisibility = (idSql: string) => string;
type QueryFieldSortContext = QueryFieldContext & {
  addJoin: (sql: string) => void;
  addMatchJoin: (sql: string) => void;
  matchedValues: QueryMatchedValues;
  constraints: (key: string) => {constant?: string; filter?: string; joined: boolean};
  visiblePeer: RelatedIssueVisibility;
};
type QuerySortExpression = string | QuerySetSort | QueryMatchedSort;
type QueryFieldSort = (allowedProjects: BoundProjectScope, context: QueryFieldSortContext) =>
  QuerySortExpression | readonly QuerySortExpression[];
export type QueryFieldColumn = {
  expression: string | ScopedExpression;
  join?: string | ((audience: QueryFieldAudience) => string | undefined);
  date?: 'day' | 'time';
  projectKey?: string;
};
export type QueryValueRule = {action?: Action} & (
  {matches: (valueSql: string, allowedProjects: string, visibleIssues: () => string) => string; additionalProjectActions?: readonly Action[]}
  | {person: {active: boolean; visible: (visibleIssues: string, personId: string) => string}}
);
export function bindQueryScope(scope: QueryScope, bind: (value: unknown) => string) {
  const used = new Set([...scope.sql.matchAll(/\$(\d+)/g)].map(([, index]) => Number(index)-1));
  const params = scope.values.map((value,index) => used.has(index) ? bind(value) : undefined);
  return scope.sql.replace(/\$(\d+)/g, (_, index: string) => params[Number(index) - 1]!);
}

export {readablePermissionGroupMembersSql as queryGroupMembers} from '../../core';

export type QueryFieldPredicate = QueryRelations & QueryFieldAudience & {
  operator: Comparison;
  operands: readonly Operand[];
  boundary?: 'after' | 'before';
  historyFilter?: string;
  historyByActor?: boolean;
  changedFrom?: Operand;
  changedTo?: Operand;
  negated: boolean;
  preferValueLookups?: boolean;
  countOnly?: boolean;
  currentUserId: string;
  // Present only when every matching issue belongs to this single project.
  projectIdSql?: string;
  issueReadGrants: (action: Action) => string;
  readableParticipants: (memberships: string) => string;
  bind: (value: unknown) => string;
  date: (operand: Operand) => string;
  restrictSecurityLevelSort?: (subset: SecurityLevelSubset) => void;
  constantSortValue?: (key: string, sql: string) => void;
  restrictSortValues?: (key: string, sql: string) => void;
  shareSortCandidates?: (key: string, issueIds: string) => string;
  // A selective relation can also provide the issue IDs for the indexed scan.
  addOrderedJoin?: (key: string, sql: string, issueIds?: string) => boolean;
  visiblePeer: RelatedIssueVisibility;
  countInPage: () => void;
  seedCandidates?: (sql: string, options?: {
    batchIds?: boolean;
    countWithPage?: boolean;
    indexed?: boolean;
    join?: {alias: string; replaces: string};
  }) => void;
  invalid: (reason: TqlReason, operand?: Operand) => never;
  allowedProjects: BoundProjectScope;
  visibleIssues: () => string;
  checkValue: (operand: Operand, rule: QueryValueRule) => void;
};
export type QueryFallbackScope = {
  issues: string;
  projectId?: string;
  selected: boolean;
  dateFloor?: string;
  requiresValue: (name: string) => boolean;
  restrict: (sql: string) => void;
  preferSequentialHistory: () => void;
  withRelation: QueryRelations['withRelation'];
};
export type Field = {
  kind: 'string' | 'date' | 'number' | 'labels' | 'user' | 'search';
  decimal?: boolean;
  expression: string;
  join?: string;
  // An indexed alternative to join when the search has few issue candidates.
  keyedJoin?: string;
  // Fallbacks group source rows against the current search scope.
  scopedJoin?: (scope: QueryFallbackScope) => string | undefined;
  // Columns read by this field when the page reuses the candidate scan.
  fallbackPageColumns?: readonly string[];
  actorJoin?: (actor: string) => string;
  id?: string;
  catalogueId?: string;
  sort?: string | readonly string[] | QueryFieldSort | false;
  sortJoin?: string;
  audienceAction?: Action;
  nonNullSort?: boolean;
  // Known array types travel through a partition as text and are restored
  // before comparison. Use true for fields with variable sort key shapes.
  arraySort?: boolean | readonly ('text[]' | 'integer[]' | null)[];
  sortBoundaryTypes?: readonly import('./sort-boundary').SortBoundaryType[];
  sortError?: TqlReason;
  column?: QueryFieldColumn;
  choices?: readonly string[];
  // Each provider emits a trusted SQL predicate over visible issue i.
  setFunctions?: ReadonlyMap<string, ((bindActor: () => string) => string) | QuerySetFunctionDefinition>;
  history?: { key: string; ids?: string; valueRule?: QueryValueRule; indexedCurrent?: boolean };
  changedOperands?: boolean;
  search?: string;
  quoted?: boolean;
  customFieldBindings?: () => readonly {id:string;name:string;projectIds:string[]}[];
  label?: string;
  // Out of sight for now: stored queries still understand the name and find nothing by it.
  closed?: boolean;
  operators?: readonly Comparison[];
  completionFunctions?: readonly {template: string; operators: readonly Comparison[]}[];
  functions?: readonly string[];
  countPageMatches?: boolean;
  heapPage?: boolean;
  heapOrder?: boolean;
  // The issue table indexes this scalar by project, value and ID for rows that have a value.
  indexedNonNullOrder?: true;
  // The field's B-tree orders live issues by project, field value and ID.
  projectIndexOrder?: boolean;
  // Whole-set page plans can use bitmap heap scans to avoid random reads.
  pageScan?: 'bitmap';
  // Only the sort needs columns mirrored in query_document_issue_rows. Its
  // predicates keep the issue indexes that a selective comparison seeks.
  compactOrder?: boolean;
  // The predicate and sort need only columns mirrored in query_document_issue_rows.
  compactRows?: boolean | ((predicate: {
    operator: Comparison; positive: boolean; required: boolean; guest: boolean; operands: readonly Operand[];
  }) => boolean);
  // An empty-field guard may be folded into a null-inclusive negation.
  emptyAwareNegation?: boolean;
  predicate?: (context: QueryFieldPredicate) => string;
  suggestions?: string | false | ((allowedProjects: BoundProjectScope, context: {
    actorId: () => string; guestScope?: (personId: string) => string; audience: QueryFieldAudience;
  }) => string);
  // A field that follows references can use related_visible for the actor's
  // full issue scope, even when the candidate query is limited to a project.
  relatedIssues?: boolean;
  forProjects?: (projects: ReadonlySet<string>, types?: ReadonlyMap<string, ReadonlySet<string>>) => Field | undefined;
};

const status = 'JOIN issue_statuses s ON s.id=i.status_id';
const type = 'JOIN issue_types t ON t.id=i.type_id';
const priority = 'JOIN issue_priorities r ON r.id=i.priority_id';
export const catalogueSortTables = new Map([
  [status, 'issue_statuses'],
  [type, 'issue_types'],
  [priority, 'issue_priorities'],
]);
const users = 'SELECT id FROM users WHERE name=VALUE OR id::text=VALUE';
export function statusHistoryIds(value: string) {
  return `SELECT DISTINCT id,project_id FROM issue_status_history_names s
    WHERE ${constantNameMatches('status', 's', value)} OR s.id::text=lower(${value})`;
}
export const statusHistoryValue: QueryValueRule = {
  matches: (value, allowed) =>
    `SELECT 1 FROM (${statusHistoryIds(value)}) s JOIN ${allowed} p ON p.id=s.project_id`,
};

const builtins: Record<string, Field> = {
  project: { kind: 'string', expression: 'p.key', id: 'p.id', heapOrder: true, compactRows: true, ...projectFunctions },
  key: {
    kind: 'string', id: 'i.id', expression: "(p.key || '-' || i.number)", heapOrder: true, compactRows: true,
    setFunctions: new Map([...hierarchySetFunctions, ...issueKeyFunctions.setFunctions]),
    completionFunctions: [...hierarchyCompletionFunctions, ...issueKeyFunctions.completionFunctions],
  },
  type: {
    kind: 'string',
    expression: 't.name',
    join: type,
    id: 'i.type_id',
    catalogueId: 't.catalogue_id',
    ...typeFunctions,
    sort: 't.position',
    suggestions: allowed => {
      const name = constantText('t', localeSql(queryLanguage()), 'name', 'tc');
      return `SELECT t.catalogue_id::text AS value,${name} AS label FROM issue_types t
        JOIN issue_type_catalogue tc ON tc.id=t.catalogue_id
        JOIN (${allowed('issue.view')}) p ON p.id=t.project_id WHERE t.available`;
    },
    history: {key: 'typeId'},
  },
  status: {
    kind: 'string',
    expression: 's.name',
    join: status,
    id: 'i.status_id',
    sort: 's.position',
    heapOrder: true,
    history: { key: 'statusId' },
  },
  level: securityLevelField,
  securityLevel: securityLevelField,
  statusCategory: {
    kind: 'string',
    expression: 's.category',
    join: status,
    column: {expression: 's.category', join: status},
    choices: ['todo', 'in_progress', 'done'],
  },
  priority: {
    kind: 'string',
    expression: 'r.name',
    join: priority,
    id: 'i.priority_id',
    sort: 'r.position',
    suggestions: allowed => {
      const name = constantText('r', localeSql(queryLanguage()));
      return `SELECT r.id::text AS value,${name} AS label FROM project_issue_priorities r
        JOIN (${allowed('issue.view')}) p ON p.id=r.project_id`;
    },
    history: {
      key: 'priorityId',
      ids: `SELECT r.id FROM issue_priorities r WHERE ${constantNameMatches('priority', 'r', 'VALUE')} OR r.id::text=lower(VALUE)`,
      valueRule: {matches: value => `SELECT FROM issue_priorities r WHERE
        ${constantNameMatches('priority', 'r', value)} OR r.id::text=lower(${value})`},
    },
  },
  assignee: {
    kind: 'user',
    id: 'i.assignee_id',
    expression: 'a.name',
    compactRows: ({operator}) => operator === 'WAS',
    join: 'LEFT JOIN users a ON a.id=i.assignee_id',
    ...inactiveUsers('i.assignee_id'),
    history: { key: 'assigneeId', ids: users },
  },
  reporter: {
    kind: 'user',
    id: 'i.author_id',
    expression: 'u.name',
    join: 'JOIN users u ON u.id=i.author_id',
    ...inactiveUsers('i.author_id'),
  },
  labels: { kind: 'labels', expression: 'i.labels', arraySort: ['text[]'], countPageMatches: true, heapPage: true, history: { key: 'labels' } },
  created: { kind: 'date', expression: 'i.created_at', heapOrder: true, compactOrder: true },
  updated: { kind: 'date', expression: 'i.updated_at' },
  resolved: { kind: 'date', expression: 'i.resolved_at', history: { key: 'resolvedAt' } },
  due: { kind: 'date', expression: 'i.due_date', history: { key: 'dueDate' } },
  parent: {
    kind: 'string',
    compactRows: true,
    id: 'parent.id',
    expression: 'parent.key',
    join: parentKeyJoin,
    relatedIssues: true,
  },
  rank: { kind: 'number', expression: 'i.number', sort: 'i.board_rank', nonNullSort: true },
  issueNumber: { kind: 'number', expression: 'i.number', nonNullSort: true, compactRows: true },
  globalText: { kind: 'search', expression: 'i.title', search: 'globalText' },
  simpleText: {
    kind: 'search', expression: 'i.title',
    compactRows: ({operator, guest, positive, operands}) => !guest && !legacySearchPending('issue') && backfillReady(issueSubstringsBackfill) &&
      ((positive ? operator === '~' : operator === '!~') || hasSearchTrigram(operands[0]?.token.text ?? '')),
  },
  text: { kind: 'search', expression: 'i.title', search: 'text' },
  summary: {
    kind: 'search',
    expression: 'i.title',
    search: 'summary',
    sort: 'i.title',
    history: { key: 'title' },
  },
  description: {
    kind: 'search',
    expression: 'i.description',
    search: 'description',
    history: { key: 'description' },
  },
  comment: { kind: 'search', expression: '', search: 'comment', compactRows: true },
  ...projectAndStatusFields,
};

export type NamedField = Field & { name: string };
export type QueryFieldCatalog = ReadonlyMap<string, NamedField>;
type QueryFieldConnection = Pick<PoolClient, 'query'>;
export type QueryFieldProvider = (client: QueryFieldConnection) => Promise<readonly NamedField[]>;
const fieldKey = (name: string, quoted = false) => (quoted ? '"' : '') + name.toLowerCase();
const jiraFieldAliases = new Map([
  ['space', 'project'], ['spacejira', 'project'],
  ['issuetype', 'type'], ['worktype', 'type'],
  ['issuekey', 'key'], ['workitem', 'key'], ['workitemkey', 'key'],
  ['story points', 'storypoints'],
]);
export function queryFieldAt(catalog: QueryFieldCatalog, name: string, quoted?: boolean) {
  if (quoted !== false) {
    const exact = catalog.get(fieldKey(name, true));
    if (exact) return exact;
  }
  const key = fieldKey(name);
  return catalog.get(key) ?? catalog.get(jiraFieldAliases.get(key) ?? key);
}
const fieldPathProviders = new Map<string, QueryFieldPathProvider>();

export function registerQueryFieldPath(name: string, provider: QueryFieldPathProvider) {
  if (!/^[a-z]+(?:\.[a-z]+)+$/.test(name) || fieldPathProviders.has(name))
    throw Error('Invalid or duplicate query field path: ' + name);
  fieldPathProviders.set(name, provider);
  return () => fieldPathProviders.delete(name);
}

export function queryFieldPathAt(name: string, bind: QueryFieldBinding): NamedField | undefined {
  const path = parseQueryFieldPath(name);
  const provider = path && fieldPathProviders.get(path.name);
  const field = path && provider?.(path, bind);
  return field && {...field, name};
}
function namedField(name: string, field: Field): NamedField {
  // SQL projections may switch from source rows to indexed columns at runtime once a backfill completes.
  return Object.defineProperties({}, {
    ...Object.getOwnPropertyDescriptors(field),
    name: {value: name, writable: true, configurable: true, enumerable: true},
  }) as NamedField;
}

const fields = new Map(
  Object.entries(builtins).map(([name, field]) => [name.toLowerCase(), namedField(name, field)]),
);
const providers = new Set<QueryFieldProvider>();
let registrationVersion = 0;

function checkField(name: string, field: Field, catalog: QueryFieldCatalog) {
  if (!name.trim() || name.trim() !== name || name.length > 128 || (field.quoted ? /\0/u : /[\u0000-\u001f\u007f]/u).test(name))
    throw Error('Invalid query field name: ' + name);
  if (catalog.has(fieldKey(name, field.quoted))) throw Error('Duplicate query field: ' + name);
  if (
    !['string', 'date', 'number', 'labels', 'user', 'search'].includes(field.kind) ||
    !field.expression?.trim()
  )
    throw Error('A query field needs a kind and SQL expression: ' + name);
  if (!field.predicate && (field.kind === 'user' || field.history?.ids) && !field.id?.trim())
    throw Error('A user or history lookup field requires an id expression: ' + name);
  if (field.history && !field.history.key?.trim())
    throw Error('A history field requires a history key: ' + name);
  if (field.kind === 'search' && !field.search)
    throw Error('A search field requires a search target: ' + name);
}

// Field expressions and joins come from trusted extension code, never from TQL input.
// A field-wide membership set is cheapest as one pass over its table. Issue
// pages disable sequential scans for the issue relations; without this TID
// range PostgreSQL reads such a set through a whole index and its heap.
export const wholeTablePass = (alias: string) => alias + ".ctid>='(0,0)'::tid";

export function registerQueryField(name: string, field: Field) {
  checkField(name, field, fields);
  const key = fieldKey(name, field.quoted);
  const registered = namedField(name, field);
  fields.set(key, registered);
  registrationVersion++;
  return () => {
    if (fields.get(key) !== registered) return;
    fields.delete(key);
    registrationVersion++;
  };
}
export function registerQueryFieldProvider(provider: QueryFieldProvider) {
  if (providers.has(provider)) throw Error('Duplicate query field provider');
  providers.add(provider);
  registrationVersion++;
  return () => {
    if (providers.delete(provider)) registrationVersion++;
  };
}

export function invalidateQueryFields() {
  registrationVersion++;
}

export const staticQueryFields = (): QueryFieldCatalog => fields;

@Injectable()
export class QueryFields implements OnModuleInit, OnModuleDestroy {
  private unsubscribe?: () => void;
  private readonly ttl = querySetting('QUERY_FIELD_CACHE_TTL_MS', 60_000);
  private cache?: { expires: number; version: number; catalog?: QueryFieldCatalog };
  constructor(@Inject(EventBus) private readonly bus: EventBus) {}

  onModuleInit() {
    this.unsubscribe = this.bus.subscribe(
      (event) => {
        if (event.type === 'query.fields.changed' || event.type === 'customfields.context.changed' ||
            event.type === 'customfields.definition.changed') this.cache = undefined;
      },
      { mode: 'broadcast', name: 'query.fields' },
    );
  }
  onModuleDestroy() {
    this.unsubscribe?.();
  }

  // Capture the generation before opening the REPEATABLE READ transaction. A request
  // using an older database snapshot cannot refill the current cache after a broadcast.
  reader() {
    const now = performance.now();
    if (this.cache?.version !== registrationVersion || now >= this.cache.expires)
      this.cache = { version: registrationVersion, expires: now + this.ttl };
    const entry = this.cache;
    return async (client: QueryFieldConnection): Promise<QueryFieldCatalog> => {
      if (entry.catalog) return entry.catalog;
      const catalog = new Map(fields);
      for (const provide of providers) {
        for (const field of await provide(client)) {
          try {
            checkField(field.name, field, catalog);
          } catch {
            invalid('', 0, 'fieldConfiguration', field.name);
          }
          catalog.set(fieldKey(field.name, field.quoted), { ...field });
        }
      }
      entry.catalog = catalog;
      return catalog;
    };
  }
}
