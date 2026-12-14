import {compatibleUpdatedSort} from './legacy-search-cursor';
import {guestRosterRegistration, guestSearchText} from './guest-search';
import { issueKeySchema, projectKeySchema } from '@taskcup/shared';
import {registeredPerson} from '../../core/selectable-people';
import {
  bindQueryScope, parentKeyJoin, parentKeyLookup, parentKeyRows, pluginQueryCallKey, queryFieldAt, queryFieldPathAt, staticQueryFields,
  statusHistoryIds, statusHistoryValue,
  type Field, type PluginQueryCall, type QueryFieldAudience, type QueryFieldPredicate, type QueryIssuePermissions, type QueryProjectScope,
  type QueryValueRule,
} from './fields';
import {securityLevelField, type SecurityLevelSubset} from './security-level';
import { distinctTextCandidates, hasSearchTrigram, regionalTextIndex, simpleTextPredicate, textPredicate, type TextHit } from './fulltext';
import { invalid } from './errors';
import {dateOperand, historyDateConditions, isCalendarDate} from './dates';
import { parseTql, type Expression, type Operand, type Token } from './parser';
import {queryMembersSql} from './members';
import {issueConstantIds, referenceFields, referenceIds, type CatalogueLookups} from './compiler-constants';
import {lastViewedField, recentViewedPrefix} from './recent-views';
import {countedMatchPage, fixedLevelPage, groupedPagePlan, indexedPagePlan, smallProjectPage} from './compiler-pages';
import {
  appendTqlCondition, boundedMatchSelector, intersectBoundedBatch, categories, commonPageColumns, compilePermissionScopes, emptyField, emptyOperand, exactIssueKeys, mandatoryProject, namedProjects,
  projectIdForKey, projectIdsForLiterals, requiredKeyFilter, requiredPredicatesIn,
  hasProjectFilter, matchingIssueRows, scopedIssueRows, scopedKeyRows, selectMatchingProjects, uuid, type QueryCompilationScope,
} from './compiler-scope';
import {compileSort, probeCustomSortCandidates, sortProjection, type CustomSortScope} from './compiler-sort';
import {indexedScalarPage, pendingCountJoins} from './compiler-pending-counts';
import {issueSourceProbe, negateWithEmpty} from './compiler-source-probe';

export {issuesPerSortPartition} from './compiler-pages';
export type {QueryCompilationScope} from './compiler-scope';

export type ValueCheck = { field: string; token: Token; rule?: QueryValueRule };

export function compileTql(
  source: string, scope: QueryCompilationScope, actorId: string, catalog = staticQueryFields(), projectScope?: QueryProjectScope,
  relatedScope?: QueryCompilationScope, unreadablePeers?: QueryCompilationScope,
  issuePermissions: QueryIssuePermissions = {
    readGrantScope: () => ({sql: 'SELECT NULL::uuid AS id,false AS general,false AS author,false AS assignee WHERE FALSE', values: []}),
    readableParticipants: () => ({match: 'FALSE'}),
  },
  audience: QueryFieldAudience = {actorId, guest: false, canRead: () => false},
  heap?: boolean,
  currentUserId = actorId,
  guest = false,
  historicalKeys = false,
  sessionId = '',
  countOnly = false,
  preferKeyedJoins = false,
  catalogueLookups?: CatalogueLookups,
  customSortScope?: CustomSortScope,
) {
  const ast = parseTql(source);
  const values = [...scope.values];
  const pluginCalls = new Map<string,PluginQueryCall>();
  const joins = new Set<string>();
  const relations = new Map<string, string>();
  const withRelation: QueryFieldPredicate['withRelation'] = (name, definition) => {
    if (!relations.has(name)) relations.set(name, definition());
    return name;
  };
  const bindValue = (value: unknown) => '$' + values.push(value);
  const registerGuestRoster = guestRosterRegistration(guest, actorId, bindValue, withRelation);
  const calendarSettings = {zone: false, weekStart: false};
  const date = dateOperand(source, bindValue, actorId, sessionId, calendarSettings);
  const anchor = mandatoryProject(catalog, ast.where);
  const projectKey = anchor === undefined ? undefined : bindValue(anchor) + '::text';
  const anchoredId = projectKey && projectIdForKey(projectKey);
  const currentProjectKey = anchoredId && '(SELECT key FROM projects WHERE id=' + anchoredId + ')';
  let requiredProjectId = anchoredId;
  type Predicate = Extract<Expression, {kind: 'predicate'}>;
  const keyFilter = requiredKeyFilter(catalog, historicalKeys, ast.where);
  const keyCandidates = keyFilter && withRelation('query_key_candidates', () =>
    'SELECT DISTINCT id FROM (' + exactIssueKeys(keyFilter.keys, bindValue) + ') selected');
  const candidateIds = keyCandidates && 'ARRAY(SELECT id FROM ' + keyCandidates + ')';
  let projectTarget = anchoredId && 'id=' + anchoredId;
  let projectList: string | undefined;
  let partitionProjectFilter: string | undefined;
  let countPartition: {node: Predicate; column: string; sql: string} | undefined;
  const pageScan = heap === undefined || !projectKey ? undefined : bindValue(heap) + '::boolean';
  const scopedJoins = new Map<Field, string | undefined>();
  let fullLegacyHistory = false;
  const candidateRestrictions: string[] = anchoredId ? ['i.project_id=' + anchoredId] : [];
  const requiredPredicates = requiredPredicatesIn(ast.where);
  const definitionAt = (token: Token) => queryFieldAt(catalog,token.text,token.kind === 'string');
  const selected = requiredPredicates.some(node => {
    const field = definitionAt(node.field);
    return field && !field.quoted && ['key','issue','project'].includes(field.name) &&
      ['=','IN'].includes(node.operator) && node.values.every(({args}) => !args);
  });
  const requiresValue = (name: string) => requiredPredicates.some(node => {
    const field = definitionAt(node.field);
    return field && !field.quoted && field.name === name &&
      ['=','!=','IN','NOT IN','<','<=','>','>=','IS NOT EMPTY'].includes(node.operator) &&
      !node.values.some(emptyOperand);
  });
  const pendingJoins = pendingCountJoins(!!keyCandidates, preferKeyedJoins);
  function fieldJoin(field: Field) {
    const keyedJoin = pendingJoins.join(field);
    if (keyedJoin) return keyedJoin;
    if (!field.scopedJoin) return candidateIds && field.join === parentKeyJoin ? parentKeyLookup(candidateIds) : field.join;
    if (!scopedJoins.has(field)) {
      const lower = field.kind === 'date' ? requiredPredicates.find(node =>
        (node.operator === '>' || node.operator === '>=') && definitionAt(node.field) === field)?.values[0] : undefined;
      scopedJoins.set(field,field.scopedJoin({
        issues: 'SELECT * FROM query_scoped_candidates',
        projectId: anchoredId,
        selected,
        dateFloor: lower && date(lower),
        requiresValue,
        restrict: sql => candidateRestrictions.push(sql),
        preferSequentialHistory: () => { fullLegacyHistory = true; },
        withRelation,
      }));
    }
    return scopedJoins.get(field);
  }
  function addFieldJoin(field: Field) {
    const join = fieldJoin(field);
    if (join) joins.add(join);
  }
  function expression(field: Field & {name: string}, anchored: boolean) {
    if (historicalKeys && !field.quoted && (field.name === 'key' || field.name === 'issue')) return 'i.key';
    if (anchored && currentProjectKey && !field.quoted) {
      if (field.name === 'project') return currentProjectKey;
      if (field.name === 'key' || field.name === 'issue') return '(' + currentProjectKey + " || '-' || i.number)";
      // A mandatory project restriction makes its catalogue columns constant.
      if (/^p\.[a-z_]+$/.test(field.expression))
        return '(SELECT ' + field.expression + ' FROM projects p WHERE p.id=' + anchoredId + ')';
    }
    return field.expression;
  }
  const {projectedProjects, allowedProjects, projectNameScope, visiblePeer, lookup, readableParticipants, issueReadGrants, ctes} =
    compilePermissionScopes(projectScope, issuePermissions, anchoredId, unreadablePeers, bindValue);
  const {typeIds, orderedConstantIds, catalogueIds} = issueConstantIds(
    anchoredId, () => projectedProjects('issue.view', 'id'), anchor, catalogueLookups);
  const textHits: TextHit[] = [];
  let requiredIssueText: TextHit | undefined;
  let usesTextIndex = false;
  const constantSortValues = new Map<string, string>();
  const sortFilters = new Map<string, string>();
  const orderedFields = new Set(ast.order.map(({field}) => queryFieldAt(catalog, field.text, field.kind === 'string')));
  const hasCustomOrder = [...orderedFields].some(field => field?.customFieldBindings);
  const preferValueLookups = customSortScope === 'projects' || customSortScope === 'people';
  let customValuePredicate = false;
  const peopleRestrictions: string[] = [];
  const ordersByRank = ast.order.length === 1 && [...orderedFields][0]?.name === 'rank';
  const orderedJoins = new Set<string>();
  const checks: ValueCheck[] = [];
  const candidate: {source?: {sql: string; batchIds?: boolean}} = {};
  let bitmapPage = false;
  // Opening issue search without a filter can need a large visibility set.
  let countPageMatches = !ast.where && ast.order.length === 0;
  let indexedHistoryPage = false;
  let parentKeySet = false;
  let indexedLookups = false;
  const heapOrder = ast.order.length > 0 && [...orderedFields].every(field => field?.heapOrder);
  let heapProject = !ast.order.length || heapOrder ? anchor : undefined;
  let countWithPage = false;
  const compactPage = [...orderedFields].every(field => field?.compactRows === true || field?.compactOrder === true);
  let usesCompactScope = ast.order.length > 0 && compactPage;
  let compactMatches = true;
  let securityLevelSubset: SecurityLevelSubset | undefined;
  let singleProject = false;
  let needsRelatedIssues = false;
  let compactRelatedIssues = false;
  const sortParameters: string[] = [];
  let actorParameter: string | undefined;
  const fallbackColumns = new Set(['id','project_id','number','created_at']);
  let canReuseScope = true;
  function collectPageColumns(field: Field & {name: string}) {
    const columns = field.fallbackPageColumns ?? (!field.quoted ? commonPageColumns.get(field.name) : undefined);
    if (!columns) canReuseScope = false;
    else for (const column of columns) fallbackColumns.add(column);
  }
  function actorJoin(field: Field) {
    if (!field.actorJoin) return undefined;
    if (!actorParameter) {
      actorParameter = bindValue(actorId) + '::uuid';
      sortParameters.push(actorParameter);
    }
    return field.actorJoin(actorParameter);
  }
  function fieldAt(token: Token, mode: 'predicate' | 'sort' = 'predicate') {
    const field =
      queryFieldAt(catalog, token.text, token.kind === 'string') ??
      queryFieldPathAt(token.text, (value, type) => {
        const parameter = bindValue(value) + '::' + type;
        if (mode === 'sort') sortParameters.push(parameter);
        return parameter;
      }) ??
      invalid(source, token.offset, 'unknownField', token.text);
    bitmapPage ||= field.pageScan === 'bitmap';
    needsRelatedIssues ||= field.relatedIssues === true;
    if (mode === 'predicate') {
      const scoped = actorJoin(field);
      if (scoped) joins.add(scoped);
    }
    if (field.search === 'description' && registerGuestRoster())
      return {...field, expression: guestSearchText('issue')};
    return field;
  }
  function historyRestriction(node: Extract<Expression, {kind: 'predicate'}>) {
    if (!node.history) return undefined;
    const {by} = node.history;
    const conditions = historyDateConditions(node.history, date, calendarSettings);
    if (by) {
      const people = by.map(({token, args}) => {
        if (args && (args.length || token.text.toLowerCase() !== 'currentuser'))
          invalid(source, token.offset, 'historyFunction');
        return args ? currentUserId : token.text;
      });
      const ids = bindValue(people) + '::text[]';
      conditions.push(`h.actor_id IN (SELECT u.id FROM users u
        WHERE ${registeredPerson('u')} AND (u.id::text=ANY(${ids}) OR u.name=ANY(${ids})))`);
    }
    return conditions.join(' AND ');
  }
  function history(field: ReturnType<typeof fieldAt>, node: Extract<Expression, { kind: 'predicate' }>,
    value: Operand | undefined, restriction: string | undefined, seedMatch = false) {
    const h = field.history ?? invalid(source, node.field.offset, 'noHistory');
    const historyField = 'h.field=' + bindValue(h.key);
    const where = restriction ? [historyField, restriction] : [historyField];
    const includeOld = !node.history?.by;
    const historyRows = 'SELECT h.issue_id FROM issue_history h WHERE ';
    const changed = (prior: string) => {
      if (!seedMatch) return 'i.id IN (' + prior + ')';
      candidate.source = {sql: 'SELECT DISTINCT issue_id FROM (' + prior + ') changed', batchIds: true};
      return 'TRUE';
    };
    const inHistory = (current: string, prior: string) => {
      if (seedMatch && (restriction || h.indexedCurrent && !emptyOperand(value))) {
        candidate.source = {
          sql: restriction ? 'SELECT DISTINCT issue_id FROM (' + prior + ') changed'
            : 'SELECT i.id AS issue_id FROM issues i WHERE i.deleted_at IS NULL AND (' + current + ') UNION ' + prior,
          batchIds: true,
        };
        return 'TRUE';
      }
      const historical = '(i.id IN (' + prior + ')) IS TRUE';
      if (restriction) return historical;
      addFieldJoin(field);
      return '((' + current + ') IS TRUE OR ' + historical + ')';
    };
    const changedEither = (match: (side: 'old_value' | 'new_value') => string) =>
      includeOld ? '(' + match('old_value') + ' OR ' + match('new_value') + ')' : '(' + match('new_value') + ')';
    const statusIds = (operand: Operand) => {
      if (operand.args) invalid(source, operand.token.offset, 'historyFunction');
      checks.push({field: field.name, token: operand.token, rule: statusHistoryValue});
      return statusHistoryIds(bindValue(operand.token.text));
    };
    const matchingStatusRows = (oldStatuses?: string, newStatuses?: string) => {
      const sides = [
        {column: 'old_value', statuses: oldStatuses},
        {column: 'new_value', statuses: newStatuses},
      ];
      // The outer match already restricts the issue to this project. Avoid a
      // second pass over the issue heap just to check the history catalogue.
      const ownerProject = anchoredId ?? 'owner.project_id';
      const statusJoins = sides.flatMap(({column, statuses}) => statuses
        ? [`JOIN (${statuses}) ${column} ON ${column}.project_id=${ownerProject}
          AND to_jsonb(${column}.id::text)=h.${column}`]
        : []);
      return 'SELECT h.issue_id FROM issue_history h ' + (anchoredId ? '' : 'JOIN issues owner ON owner.id=h.issue_id ')
        + statusJoins.join(' ') + ' WHERE ' + where.join(' AND ');
    };
    if (node.operator === 'CHANGED') {
      if (field.name === 'status' && (node.changedFrom || node.changedTo)) {
        const from = node.changedFrom && statusIds(node.changedFrom);
        const to = node.changedTo && statusIds(node.changedTo);
        return changed(matchingStatusRows(from, to));
      }
      const endpoints = [['old_value', node.changedFrom], ['new_value', node.changedTo]] as const;
      for (const [side, endpoint] of endpoints) {
        if (!endpoint) continue;
        const column = 'h.' + side;
        const current = field.kind === 'user' && endpoint.args?.length === 0 &&
          endpoint.token.text.toLowerCase() === 'currentuser';
        if (emptyOperand(endpoint)) {
          const empty = field.kind === 'labels' ? '[]' : field.kind === 'search' ? '""' : 'null';
          where.push(column + "='" + empty + "'::jsonb");
        } else if (field.kind === 'date') {
          const instant = date(endpoint);
          const cast = '(' + column + " #>> '{}')::timestamptz";
          const compare = isCalendarDate(endpoint) ? cast + '::date=(' + instant + ')::date' : cast + '=' + instant;
          where.push('CASE WHEN ' + historyField + ' THEN ' + compare + ' ELSE false END');
        } else if (field.decimal) {
          where.push(column + '=to_jsonb(' + bindValue(decimal(endpoint)) + '::double precision)');
        } else {
          if (endpoint.args && !current) invalid(source, endpoint.token.offset, 'historyFunction');
          if (!current && (h.valueRule || ['type','assignee','reporter','priority'].includes(field.name)))
            checks.push({field:field.name, token:endpoint.token, rule:h.valueRule});
          const param = bindValue(current ? currentUserId : endpoint.token.text) + '::text';
          const ids = field.name === 'type' ? typeIds(param, uuid.test(endpoint.token.text))
            : !current && h.ids?.replaceAll('VALUE', param);
          where.push(field.kind === 'labels' ? column + ' ? ' + param
            : ids ? column + ' IN (SELECT to_jsonb(id::text) FROM (' + ids + ') wanted)'
              : column + '=to_jsonb(' + param + ')');
        }
      }
      return changed(historyRows + where.join(' AND '));
    }
    if (!value) invalid(source, node.field.offset, 'historyValue');
    if (emptyOperand(value)) {
      const emptyJson = field.kind === 'labels' ? "'[]'::jsonb" : "'null'::jsonb";
      const oldOrNew = (col: string) =>
        col +
        ' IS NULL OR ' +
        col +
        '=' +
        emptyJson +
        (field.kind === 'search' ? ' OR ' + col + '=\'""\'::jsonb' : '');
      where.push(changedEither(side => oldOrNew('h.' + side)));
      return inHistory(emptyField(field,field.expression,bindValue,actorId,withRelation), historyRows + where.join(' AND '));
    }
    if (field.kind === 'date') {
      const timestamp = date(value);
      const day = isCalendarDate(value);
      const same = (sql: string) =>
        day ? '(' + sql + ')::date=(' + timestamp + ')::date' : sql + '=' + timestamp;
      const prior = (column: string) => '(h.' + column + " #>> '{}')::timestamptz";
      where.push(
        'CASE WHEN ' +
          historyField +
          ' THEN ' + changedEither(side => same(prior(side))) + ' ELSE false END',
      );
      return inHistory(same(field.expression), historyRows + where.join(' AND '));
    }
    if (field.name === 'status') {
      const ids = statusIds(value);
      const historical = 'i.id IN (' + [
        ...(includeOld ? [matchingStatusRows(ids)] : []), matchingStatusRows(undefined, ids),
      ].join(' UNION ALL ') + ')';
      return restriction ? historical
        : '(i.status_id IN (SELECT id FROM (' + ids + ') matching_status) OR ' + historical + ')';
    }
    if (field.decimal) {
      const number = bindValue(decimal(value)) + '::double precision';
      where.push(changedEither(side => 'h.' + side + '=to_jsonb(' + number + ')'));
      return inHistory(field.expression + '=' + number, historyRows + where.join(' AND '));
    }
    if (!value.args && (h.valueRule || ['type', 'assignee', 'reporter'].includes(field.name)))
      checks.push({ field: field.name, token: value.token, rule: h.valueRule });
    const user =
      field.kind === 'user' && value.token.text.toLowerCase() === 'currentuser' && value.args?.length === 0;
    if (value.args && !user) invalid(source, value.token.offset, 'historyFunction');
    const param = bindValue(user ? currentUserId : value.token.text);
    const explicitId = uuid.test(value.token.text);
    const historyIds = field.name === 'type' ? typeIds(param, explicitId)
      : !user && (field.catalogueId || !explicitId) && h.ids?.replaceAll('VALUE', param);
    if (historyIds && field.id) {
      // Resolve namesakes before probing the old and new value indexes. The
      // current value is already on the visible row, so the historical
      // membership set never needs another scan of visible issues.
      if (field.kind === 'user' && ast.where === node && !ast.order.length) {
        countPageMatches = true;
        indexedHistoryPage = true;
      }
      const ids = lookup(historyIds);
      const wanted = '(SELECT id FROM ' + ids + ')';
      const historical = 'ARRAY(SELECT to_jsonb(id::text) FROM ' + ids + ')';
      // Bind the resolved values as index keys. A join to the name lookup
      // can walk the entire history for this field when its statistics lag.
      const historySide = (column: 'old_value' | 'new_value') =>
        historyRows + 'h.' + column + '=ANY(' + historical + ') AND ' + where.join(' AND ');
      const prior = lookup([...(includeOld ? [historySide('old_value')] : []), historySide('new_value')].join(' UNION ALL '));
      const matchedHistory = '(i.id IN (SELECT issue_id FROM ' + prior + ')) IS TRUE';
      if (restriction) return matchedHistory;
      return '((' + field.id + '=ANY(ARRAY' + wanted + ')) IS TRUE OR ' + matchedHistory + ')';
    }
    const historicalMatch = (column: string) =>
      field.kind === 'labels' ? column + ' ? ' + param : column + '=to_jsonb(' + param + '::text)';
    where.push(changedEither(side => historicalMatch('h.' + side)));
    let current = field.expression + '=' + param;
    if (field.id) current = field.id + '=' + param + '::uuid';
    if (field.kind === 'labels') current = field.expression + ' @> ARRAY[' + param + ']::text[]';
    return inHistory(current, historyRows + where.join(' AND '));
  }
  function decimal(value: Operand) {
    const {text, offset} = value.token;
    if (value.args || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(Number(text)))
      invalid(source, offset, 'number');
    return Number(text);
  }
  function readableParent() {
    needsRelatedIssues = true;
    return 'i.parent_id IS NOT NULL AND ' + visiblePeer('i.parent_id');
  }

  function predicate(
    node: Extract<Expression, { kind: 'predicate' }>,
    positive: boolean,
    bind = bindValue,
    required = false,
    projectNames = projectNameScope,
  ): string {
    const { operator, values: operands } = node;
    const registered = queryFieldAt(catalog, node.field.text, node.field.kind === 'string');
    for (const operand of operands)
      if (
        operand.args &&
        /^(open|closed)sprints$/i.test(operand.token.text) &&
        !registered?.predicate && !registered?.setFunctions?.has(operand.token.text.toLowerCase())
      )
        invalid(source, operand.token.offset, 'sprintUnavailable');
    const field = fieldAt(node.field);
    if (bind === bindValue) {
      collectPageColumns(field);
      if (operator === 'WAS' || operator === 'CHANGED' || operands.some(({args}) => args) && field.kind !== 'date')
        canReuseScope = false;
    }
    if (bind === bindValue && scope.documentIssueSql) {
      const documentText = !field.quoted && !field.predicate && (operator === '~' || operator === '!~') &&
        (field.search === 'text' || field.search === 'comment' || field.search === 'globalText');
      const participant = !field.quoted && (field.name === 'voter' || field.name === 'watcher') &&
        ['=', '!=', 'IN', 'NOT IN'].includes(operator) && !operands.some(emptyOperand);
      const compactRows = typeof field.compactRows === 'function'
        ? field.compactRows({operator, positive, required, guest, operands}) : field.compactRows === true;
      const compactSet = operands.length > 0 && operands.every(operand => {
        const set = operand.args && field.setFunctions?.get(operand.token.text.toLowerCase());
        return typeof set === 'object' && set?.compactRows === true;
      });
      const compactField = documentText || participant || compactRows || compactSet;
      usesCompactScope ||= compactField;
      countPageMatches ||= documentText;
      compactMatches &&= compactField;
    }
    if ((node.changedFrom || node.changedTo) && !field.history && !field.changedOperands)
      invalid(source, node.field.offset, 'changedStatus');
    const missingValue = (field.kind === 'date' || field.kind === 'labels') && operator === 'IS EMPTY';
    const dateFunction = field.kind === 'date' && operands.some(({args}) => args !== undefined);
    const broadOperator = operator === '!=' || operator === 'NOT IN' || operator === '!~' || operator === 'IS EMPTY';
    const orderUsesHeap = heapOrder && orderedFields.has(field);
    if (bind === bindValue && field.name !== 'project' &&
      !(missingValue || orderUsesHeap || (dateFunction && !positive) || (field.heapPage && broadOperator)))
      heapProject = undefined;
    countPageMatches ||= field.countPageMatches === true || missingValue || dateFunction || operator === 'WAS' || operator === 'CHANGED';
    const restriction = historyRestriction(node);
    if (field.predicate) {
      addFieldJoin(field);
      customValuePredicate ||= !!field.customFieldBindings && operator !== 'CHANGED';
      const customPredicate = field.predicate;
      const boundary = node.history?.after ? 'after' : node.history?.before ? 'before' : undefined;
      const one = (values: readonly Operand[]) => customPredicate({
        operator,
        operands: operator === 'CHANGED' && boundary ? [node.history![boundary]!] : values,
        boundary,
        historyFilter: restriction,
        historyByActor: !!node.history?.by,
        changedFrom: node.changedFrom,
        changedTo: node.changedTo,
        negated: positive === Boolean(node.historyNegated),
        countOnly,
        preferValueLookups,
        ...audience,
        actorId,
        currentUserId,
        projectIdSql: anchoredId,
        issueReadGrants,
        readableParticipants,
        bind,
        date,
        allowedProjects,
        visiblePeer,
        checkValue: (operand, rule) => checks.push({ field: field.name, token: operand.token, rule }),
        restrictSecurityLevelSort: required && !securityLevelSubset ? subset => {securityLevelSubset = subset;} : undefined,
        withRelation,
        visibleIssues: () => {
          needsRelatedIssues = true;
          return 'SELECT * FROM related_visible';
        },
        countInPage: () => { countWithPage = true; },
        pageIssueIds: candidateIds,
        seedCandidates: required && !keyCandidates && !candidate.source && !node.historyNegated && operands.length <= 1 ? (sql, options) => {
          candidate.source = {sql, batchIds: options?.batchIds ?? !options?.indexed};
          countWithPage ||= options?.countWithPage ?? false;
        } : undefined,
        constantSortValue: required && positive ? (key, sql) => constantSortValues.set(key, sql) : undefined,
        restrictSortValues: required && positive ? (key, sql) => sortFilters.set(key, sql) : undefined,
        shareSortCandidates: required && positive && orderedFields.has(field) ? (key, sql) => {
          const relation = withRelation('query_sort_ids_' + relations.size, () => sql);
          const ids = 'SELECT issue_id FROM ' + relation;
          sortFilters.set(key, ids);
          return ids;
        } : undefined,
        addOrderedJoin: required && positive && orderedFields.has(field) ? (key, sql, issueIds) => {
          if (orderedJoins.has(key)) return false;
          joins.add(sql);
          orderedJoins.add(key);
          if (issueIds && !keyCandidates && !candidate.source) candidate.source = {sql: issueIds, batchIds: true};
          return true;
        } : undefined,
        invalid: (reason, operand) =>
          invalid(source, operand?.token.offset ?? node.field.offset, reason, operand?.token.text),
      });
      if (operator === 'WAS') return '(' + (node.historyNegated ? 'NOT ' : '') + '(' +
        operands.map(value => one([value])).join(' OR ') + '))';
      return one(operands);
    }
    if (field.operators && !field.operators.includes(operator)) invalid(source, node.field.offset, 'fieldOperator');
    const expr = expression(field, bind === bindValue);
    if (operator === 'WAS' || operator === 'CHANGED') {
      const seedMatch = required && positive && !node.historyNegated && !candidate.source && !keyCandidates && operands.length <= 1;
      const matches = operator === 'WAS' ? operands.map(value => history(field, node, value, restriction, seedMatch))
        : [history(field, node, undefined, restriction, seedMatch)];
      return '(' + (node.historyNegated ? 'NOT ' : '') + '(' + matches.join(' OR ') + '))';
    }
    countPageMatches ||= referenceFields.has(field.name) || field.name === 'parent' || field.kind === 'search' ||
      operator === '!=' || operator === 'NOT IN';
    const emptyEquality = (operator === '=' || operator === '!=') && emptyOperand(operands[0]);
    if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY' || emptyEquality) {
      if (field.name === 'parent') {
        const present = operator === 'IS NOT EMPTY' || operator === '!=';
        return '(' + readableParent() + ') IS ' + (present ? '' : 'NOT ') + 'TRUE';
      }
      if (!referenceFields.has(field.name)) addFieldJoin(field);
      const empty = !field.quoted && ['project', 'statusCategory', 'key', 'issue', 'rank', 'issueNumber'].includes(field.name)
        ? 'FALSE' : emptyField(field,expr,bind,actorId,withRelation);
      return operator === 'IS NOT EMPTY' || operator === '!=' ? '(NOT (' + empty + '))' : '(' + empty + ')';
    }
    if (operator === '~' || operator === '!~') {
      if (field.name === 'key') {
        const value = operands[0]!;
        if (value.args) invalid(source, value.token.offset, 'fullText');
        const prefix = bind(value.token.text.toUpperCase());
        return (operator === '!~' ? 'NOT ' : '') + 'starts_with(' + expr + ',' + prefix + ')';
      }
      if (field.name === 'simpleText') {
        const value = operands[0]!;
        if (value.args) invalid(source, value.token.offset, 'string');
        const param = bind('%' + value.token.text.replace(/[\\%_]/g, '\\$&') + '%');
        const inlineExclusion = positive === (operator === '!~') && !hasSearchTrigram(value.token.text);
        return (operator === '!~' ? 'NOT ' : '') +
          simpleTextPredicate(param, registerGuestRoster(), inlineExclusion, candidateIds);
      }
      const value = operands[0]!;
      if (!field.search || value.args) invalid(source, node.field.offset, 'fullText');
      usesTextIndex = true;
      const hit = { field: field.search!, value: value.token.text };
      const positiveMatch = positive === (operator === '~');
      if (positiveMatch) textHits.push(hit);
      if (required && positiveMatch && (hit.field === 'summary' || hit.field === 'description')) requiredIssueText ??= hit;
      const param = bind(hit.value);
      const guest = registerGuestRoster();
      const combined = ['text', 'globalText', 'comment'].includes(hit.field);
      const person = combined ? bind(actorId) : undefined;
      const regional = regionalTextIndex();
      if (required && positiveMatch && (regional || combined && !ordersByRank) && !keyCandidates && !candidate.source) {
        candidate.source = {sql: distinctTextCandidates(hit.field, param, guest, person), batchIds: !regional};
        return 'TRUE';
      }
      return (operator === '!~' ? 'NOT ' : '') + '(' +
        textPredicate(hit.field, param, guest, required && positiveMatch && !ordersByRank, person, candidateIds) + ')';
    }
    if (field.kind === 'search' && !['summary', 'description'].includes(field.search!))
      invalid(source, node.field.offset, 'textOperator');
    const negative = operator === '!=' || operator === 'NOT IN';
    const cmp = negative || operator === 'IN' ? '=' : operator;
    if (required && (negative || operator === '<' || operator === '>') && field.name === 'project' && anchor &&
      operands.some(({token, args}) => !args && token.kind === 'word' && token.text === anchor)) return 'FALSE';
    if (required && field.name === 'project' && operator === 'IN' && operands.every(({args,token}) =>
      !args && token.kind === 'word' && (uuid.test(token.text) || projectKeySchema.safeParse(token.text).success))) {
      const candidates = projectIdsForLiterals(operands.map(({token})=>token.text),bind);
      projectList ??= candidates;
      const matching = 'ANY(ARRAY(' + candidates + '))';
      const filter = 'i.project_id=' + matching;
      if (!projectTarget) {
        projectTarget = 'id=' + matching;
        partitionProjectFilter = filter;
      }
      return filter;
    }
    if (!field.quoted && (field.name === 'key' || field.name === 'issue') && cmp === '=' && operands.every(value => !value.args)) {
      if (node === keyFilter?.node && bind === bindValue) return 'TRUE';
      const keys = operands.map(value => issueKeySchema.safeParse(value.token.text));
      if (keys.every(key => key.success)) {
        const normalized = keys.map(key => key.data);
        const match = historicalKeys ? 'i.key=ANY(' + bind(normalized) + '::text[])'
          : 'i.id=ANY(ARRAY(' + exactIssueKeys(normalized, bind) + '))';
        return (negative ? 'NOT ' : '') + '(' + match + ')';
      }
    }
    // Issue numbers in a named project are a unique key. Seek those issues
    // instead of reading the project, then recheck visibility by ID.
    if (!field.quoted && ['rank','issueNumber'].includes(field.name) && required && positive && cmp === '=' && !negative && anchoredId &&
        !keyCandidates && !candidate.source && operands.every(({args, token}) => !args && /^-?\d{1,9}$/.test(token.text))) {
      const numbers = bind(operands.map(({token}) => Number(token.text))) + '::int[]';
      candidate.source = {
        sql: 'SELECT id AS issue_id FROM issues WHERE project_id=' + anchoredId + ' AND number=ANY(' + numbers + ')',
        batchIds: true,
      };
      return 'i.number=ANY(' + numbers + ')';
    }
    // Resolve a required catalogue predicate as an ID set. A complement
    // can also use equality against the remaining catalogue IDs.
    const reference = !field.quoted && referenceFields.get(field.name);
    const cataloguePartition = reference && ['type', 'status', 'statusCategory', 'priority'].includes(field.name);
    if (required && positive && cmp === '=' && reference && cataloguePartition &&
        operands.every(({args, token}) => !args && !uuid.test(token.text))) {
      const ids = catalogueIds(field.name, operands, bind, negative, (token, literal) => {
        if (field.choices && !field.choices.includes(literal)) invalid(source, token.offset, 'unknownValue', token.text);
        if (field.name !== 'statusCategory') checks.push({field: field.name, token});
      });
      countPartition ??= {node, column: reference.id, sql: ids};
      return reference.id + '=ANY(ARRAY(' + ids + '))';
    }
    const matches = operands.map((value) => {
      const { text, offset } = value.token;
      const set = value.args && field.setFunctions?.get(text.toLowerCase());
      if (set && value.args) {
        // Compact queries require an explicit projection contract.
        compactMatches &&= typeof set !== 'function' && set.compactRows === true;
        if (typeof set === 'function') {
          if (value.args.length || !['IN', 'NOT IN'].includes(operator)) invalid(source, offset, 'setFunction');
          return set(() => bind(currentUserId));
        }
        if (!(set.operators ?? ['IN', 'NOT IN']).includes(operator)) invalid(source, offset, 'fieldOperator');
        needsRelatedIssues ||= set.relatedIssues === true;
        countPageMatches ||= set.relatedIssues === true;
        compactRelatedIssues ||= set.relatedIssues === true && set.compactRows === true;
        indexedLookups ||= set.indexedLookups === true;
        return set.withArguments({token: value.token, args: value.args}, {
          actorId, currentUserId, bind, allowedProjects, visiblePeer, date, lookup, projectId:anchoredId ?? 'i.project_id',
          pluginCall: call => pluginCalls.set(pluginQueryCallKey(call),call),
          checkValue: (operand, rule) => checks.push({field: field.name, token: operand.token, rule}),
          seedCandidates: required && !keyCandidates && !negative && operands.length === 1 && !candidate.source
            ? (sql, options) => { candidate.source = {sql, batchIds: options?.batchIds ?? !options?.indexed}; } : undefined,
          invalid: (reason, operand) =>
            invalid(source, operand?.token.offset ?? offset, reason, operand?.token.text),
        });
      }
      if (value.args && field.kind !== 'date') {
        if (field.kind !== 'user') invalid(source, offset, 'fieldFunction');
        if (text.toLowerCase() === 'currentuser' && !value.args.length)
          return field.id + ' ' + cmp + ' ' + bind(currentUserId) + '::uuid';
        if (
          text.toLowerCase() === 'membersof' &&
          value.args.length === 1 &&
          ['IN', 'NOT IN'].includes(operator)
        )
          return field.id + ' IN (' + queryMembersSql(value.args[0]!.text, {...audience, bind}) + ')';
        invalid(source, offset, 'unknownFunction');
      }
      const issueKey = ['key','issue','parent'].includes(field.name) ? issueKeySchema.safeParse(text) : undefined;
      const literal = field.name === 'statusCategory' ? (categories.get(text.toLowerCase()) ?? text) : issueKey?.data ?? text;
      if (field.choices && !field.choices.includes(literal)) invalid(source, offset, 'unknownValue', text);
      if (field.kind === 'date') {
        addFieldJoin(field);
        return expr + ' ' + cmp + ' ' + date(value);
      }
      if (field.kind === 'number') {
        if (field.decimal) {
          addFieldJoin(field);
          return expr + ' ' + cmp + ' ' + bind(decimal(value)) + '::double precision';
        }
        if (!/^-?\d{1,9}$/.test(text)) invalid(source, offset, 'integer');
      }
      if (
        ['type', 'status', 'priority'].includes(field.name) ||
        ['assignee', 'reporter', 'creator'].includes(field.name)
      )
        checks.push({ field: field.name, token: value.token });
      const param = required && field.name === 'project' && projectKey && literal === anchor ? projectKey : bind(literal);
      if (required && positive && operator === '=' && !field.sort && !field.sortJoin && !field.quoted) {
        if (field.decimal) constantSortValues.set(field.name, param + '::double precision');
        else if (['assignee', 'reporter', 'creator'].includes(field.name) && !uuid.test(text))
          constantSortValues.set(field.name, param + '::text');
      }
      if (required && field.name === 'project' && !negative && cmp === '=' && (uuid.test(text) || param === projectKey)) {
        const id = uuid.test(text) ? param + '::uuid' : projectIdForKey(param);
        if (operands.length === 1) {
          singleProject = true;
          requiredProjectId ??= id;
          projectTarget ??= 'id=' + id;
        }
        const equals = 'i.project_id=' + id;
        return pageScan && projectKey === param
          ? '(CASE WHEN ' + pageScan + ' THEN i.project_id IS NOT DISTINCT FROM ' + id + ' ELSE ' + equals + ' END)'
          : equals;
      }
      if (field.name === 'project' && cmp === '=' && !uuid.test(literal)) {
        if (value.token.kind === 'word' && projectKeySchema.safeParse(literal).success) return (bind === bindValue ? 'i.project_id' : 'p.id') + '=' + projectIdForKey(param);
        const id = bind === bindValue ? 'i.project_id' : 'p.id';
        return id + '=ANY(ARRAY(' + namedProjects(param, projectNames()) + '))';
      }
      if (field.name === 'parent' && cmp === '=') {
        const exact = issueKey?.success;
        if (exact || uuid.test(text)) {
          const id = exact ? `SELECT peer.id FROM issues peer
            WHERE peer.project_id=${projectIdForKey(`split_part(${param}::text,'-',1)`)}
              AND peer.number=split_part(${param}::text,'-',2)::int`
            : 'SELECT ' + param + '::uuid';
          if (exact && required && operator === '=') constantSortValues.set('parent', `((SELECT key FROM projects WHERE id=${projectIdForKey(`split_part(${param}::text,'-',1)`)}) || '-' || split_part(${param}::text,'-',2))`);
          if (required && positive && !negative)
            return '(i.parent_id=ANY(ARRAY(' + id + ')) AND ' + readableParent() + ')';
          return '(CASE WHEN ' + readableParent() + ' THEN i.parent_id IN (' + id + ') END)';
        }
      }
      if (field.name === 'parent' && !field.quoted && ['<', '<=', '>', '>='].includes(cmp)) {
        // Compare the keys of the readable parents once. The children are
        // then a set lookup, and a parent outside that set stays unknown.
        needsRelatedIssues = true;
        parentKeySet = true;
        const parents = withRelation('query_parent_keys', () => parentKeyRows(candidateIds));
        const member = 'i.parent_id=ANY(ARRAY(SELECT id FROM ' + parents + ' WHERE key ' + cmp + ' ' + param + '))';
        if (required && positive) return member;
        return '(CASE WHEN i.parent_id=ANY(ARRAY(SELECT id FROM ' + parents + ')) THEN ' + member + ' END)';
      }
      if (field.kind === 'labels') {
        if (cmp !== '=') invalid(source, offset, 'labelsOperator');
        return expr + ' @> ARRAY[' + param + ']::text[]';
      }
      const reference = referenceFields.get(field.name);
      const explicitId = uuid.test(text);
      const project = bind === bindValue ? anchoredId : 'p.id';
      if (reference && cmp !== '=' && ['type', 'status', 'priority'].includes(field.name)) {
        const ids = orderedConstantIds(field.name, reference.table, cmp, param, explicitId, project);
        return '(' + reference.id + ' IN (' + ids + ')) IS TRUE';
      }
      if (field.name === 'type') return '(i.type_id IN (' + typeIds(param, explicitId, project) + ')) IS TRUE';
      if (field.id && explicitId) {
        const comparison = field.id + ' ' + cmp + ' ' + param + '::uuid';
        if (cmp === '=' && field.catalogueId) {
          addFieldJoin(field);
          return '(' + comparison + ' OR ' + field.catalogueId + '=' + param + '::uuid)';
        }
        if (!field.id.startsWith('i.')) addFieldJoin(field);
        return comparison;
      }
      if (reference) {
        const match = reference.id + '=ANY(ARRAY(' + referenceIds(field.name, param, cmp) + '))';
        if (required && positive && !negative) return match;
        return reference.nullable ? '(CASE WHEN ' + reference.id + ' IS NOT NULL THEN ' + match + ' END)'
          : '(' + match + ') IS TRUE';
      }
      addFieldJoin(field);
      return expr + ' ' + cmp + ' ' + param;
    });
    return '(' + (negative ? 'NOT ' : '') + '(' + matches.join(' OR ') + '))';
  }
  const probe = issueSourceProbe(definitionAt);
  let neverMatches = false;
  function emit(node: Expression, positive = true, required = true): string {
    if (node.kind === 'predicate') {
      const sql = predicate(node, positive, bindValue, required);
      probe.register(node, sql, positive);
      if (required && positive && (sql === 'FALSE' || sql === '(FALSE)')) neverMatches = true;
      if (required && positive && !anchoredId && (node.operator === '=' || node.operator === 'IN') &&
          node.values.every(({args}) => !args)) {
        const field = definitionAt(node.field);
        if (field && !field.quoted && field.name === 'project') candidateRestrictions.push(sql);
      }
      if (hasCustomOrder && required && positive && node.operator === '=' && !emptyOperand(node.values[0])) {
        const field = definitionAt(node.field);
        if (field && !field.quoted && ['assignee','reporter','creator'].includes(field.name)) peopleRestrictions.push(sql);
      }
      pendingJoins.restrict(node, definitionAt(node.field), sql, required && positive);
      return sql;
    }
    if (node.kind === 'not') return '(NOT ' + emit(node.child, !positive, false) + ')';
    const comparison = negateWithEmpty(node, definitionAt);
    if (comparison) return '(' + predicate(comparison, positive, bindValue, false) + ') IS NOT TRUE';
    return '(' + node.children.map(child => emit(child, positive, required && node.kind === 'and'))
      .join(node.kind === 'and' ? ' AND ' : ' OR ') + ')';
  }
  const selectProjects = (projects: ReturnType<QueryProjectScope>, withTypes = false) =>
    selectMatchingProjects(projects, withTypes, ast.where, catalog, projectScope, predicate);
  const where = ast.where ? emit(ast.where) : 'TRUE';
  const setJoinInCount = pendingJoins.set;
  // A mandatory indexed candidate restriction can drive the scan even on an
  // imported project with stale statistics. Recheck normal visibility by ID.
  const seed = candidate.source;
  const batchIds = seed?.batchIds && 'ARRAY(' + seed.sql + ')';
  const {sourceRows, matchRows} = matchingIssueRows(joins, where, keyCandidates, seed);
  const matches = matchRows();
  const sortProjects: QueryFieldPredicate['allowedProjects'] = action => projectedProjects(action, 'id');
  let sortActor: string | undefined;
  const fieldContext = {
    withRelation,
    audience,
    issueReadGrants,
    pageIssueIds: candidateIds,
    actorId: () => {
      sortActor ??= bindValue(actorId);
      return '(SELECT id FROM sort_actor)';
    },
    visibleIssues: () => {
      needsRelatedIssues = true;
      return 'SELECT * FROM related_visible';
    },
  };
  const compiledSort = compileSort({
    source, orderBy: ast.order, projectKey: currentProjectKey, constantSortValues, sortFilters, orderedJoins, fieldContext,
    sortProjects, visiblePeer, fieldAt, collectPageColumns, actorJoin, fieldJoin, expression,
    countPageMatches,
  });
  const {sort, order, sortJoins} = compiledSort;
  const legacyUpdatedOrder = compatibleUpdatedSort(compiledSort);
  const updatedOnly = sort.length === 1 && sort[0]?.expression === 'i.updated_at';
  countPageMatches = compiledSort.countPageMatches;
  const fallbackAggregate = [...scopedJoins.values()].some(Boolean);
  const joinsReadCandidates = [...scopedJoins.values()].some(join => join?.includes('query_scoped_candidates'));
  const reuseScope = joinsReadCandidates && canReuseScope && !seed && !keyCandidates;
  if (candidateIds) candidateRestrictions.push('i.id=ANY(' + candidateIds + ')');
  const candidateScope = (materialized: boolean) => fallbackAggregate
    ? ', query_scoped_candidates AS ' + (materialized ? '' : 'NOT ') + 'MATERIALIZED (SELECT ' +
      (materialized ? [...fallbackColumns].map(column => 'i.' + column).join(',') : 'i.*') +
      ' FROM visible i LEFT JOIN projects p ON p.id=i.project_id' +
      (candidateRestrictions.length ? ' WHERE ' + [...new Set(candidateRestrictions)].join(' AND ') : '') + ')'
    : '';
  const related = needsRelatedIssues && relatedScope ? bindQueryScope(relatedScope, bindValue) : undefined;
  const excluded = needsRelatedIssues && unreadablePeers ? bindQueryScope(unreadablePeers, bindValue) : undefined;
  const projectSql = scope.projectSql;
  const projectKeys = projectSql && sort.some(({expression}) => expression === 'p.key')
    ? withRelation('query_project_keys', () => `SELECT jsonb_object_agg(p.id::text,p.key) AS keys
        FROM projects p JOIN (${projectSql}) readable USING(id)`)
    : undefined;
  const selectedProjects = projectSql && !projectTarget && ast.where && hasProjectFilter(catalog,ast.where)
    ? withRelation('query_page_projects', () =>
        bindQueryScope(selectProjects({sql: projectSql, values: scope.values}), bindValue))
    : undefined;
  const otherCtes =
    (needsRelatedIssues ? ', related_visible AS NOT MATERIALIZED (' +
      (related ?? 'SELECT * FROM visible') +
      ')' +
      (compactRelatedIssues ? ', related_compact_visible AS NOT MATERIALIZED (' +
        (related ?? scope.documentIssueSql ?? 'SELECT * FROM related_visible') + ')' : '') +
      (excluded ? ', related_issue_exclusions AS MATERIALIZED (' + excluded + ')' : '')
      : '') +
    ctes() +
    (sortActor ? ', sort_actor AS (SELECT ' + sortActor + '::uuid AS id)' : '') +
    [...relations].map(([name, sql]) => ', ' + name + ' AS MATERIALIZED (' + sql + ')').join('') +
    // Match-only queries share the plan's parameter list. Declare sort-only
    // parameters in a prunable CTE so PostgreSQL can type them in those queries.
    (sortParameters.length ? ', sort_parameters AS (SELECT ' + sortParameters.join(',') + ')' : '');
  const sortColumns = sortProjection(compiledSort);
  const {directSort, setSort, afterMatching} = sortColumns;
  const scopedRows = (sql: string, byIds?: QueryCompilationScope['byIssueIds'], compact = false, reuse = false) =>
    scopedIssueRows(scope, sql, otherCtes + scopedKeyRows(keyCandidates,candidateIds,anchoredId,byIds),
      candidateScope(reuse), seed, batchIds, requiredProjectId, byIds, compact);
  const projectIds = scope.projectSql && 'ARRAY(SELECT id FROM (' + scope.projectSql + ') readable_projects' +
    (projectTarget ? ' WHERE ' + projectTarget : '') + ')';
  const sortScope = afterMatching && customSortScope === 'projects' && projectIds && scope.forProjects && !seed && !keyCandidates
    ? scope.forProjects(projectIds) : scope.sql;
  const from = scopedRows(scope.sql, scope.byIssueIds);
  const orderedFrom = sortScope === scope.sql ? from : scopedRows(sortScope);
  const compactFrom = compactMatches && scope.documentIssueSql &&
    (usesCompactScope || updatedOnly) ? scopedRows(scope.documentIssueSql,scope.documentByIssueIds,true) : undefined;
  const documentFrom = compactPage ? compactFrom : undefined;
  // The compact primary key serves explicit IDs. Open project ranges use the
  // issue table's existing project indexes, keeping the compact rows writable.
  const joinsParentKeys = joins.has(parentKeyJoin) || sortJoins.has(parentKeyJoin);
  const fallbackFrom = reuseScope ? scopedRows(scope.sql, undefined, false, true) : undefined;
  const pageFrom = fallbackFrom ?? (afterMatching && customSortScope !== 'wide' ? orderedFrom
    : !keyCandidates && !seed && joinsParentKeys ? from : documentFrom ?? from);
  const rows = matchRows(sortJoins);
  const pageSourceRows = fallbackFrom ? ' FROM query_scoped_candidates i' : sourceRows;
  const pageRows = fallbackFrom ? matchRows(sortJoins, pageSourceRows) : rows;
  const leadingSort = ast.order[0];
  const leadingField = leadingSort && definitionAt(leadingSort.field);
  const scalar = indexedScalarPage(ast.where, leadingField, definitionAt, {
    available: !afterMatching && sort.length === 1 && !!anchoredId && !keyCandidates && !seed && !fallbackAggregate,
    indexScope: scope.indexedIssueSql, unjoined: !joins.size && !sortJoins.size, matches,
    withScope: sql => 'WITH visible AS NOT MATERIALIZED (' + sql + ')' + otherCtes + ' ',
  });
  // A mandatory level predicate can make the leading sort key constant even
  // while the matching issues are split between the old and replacement IDs.
  const secondSort = ast.order[1]?.field;
  const secondary = secondSort && queryFieldAt(catalog, secondSort.text, secondSort.kind === 'string')?.name;
  const ordersByIssueRankOrNumber = ast.order.length === 2 && (secondary === 'rank' || secondary === 'issueNumber');
  const uniformLevel = !afterMatching && singleProject && leadingField?.predicate === securityLevelField.predicate && securityLevelSubset && !seed
    && (ast.order.length === 1 || ordersByIssueRankOrNumber)
    ? fixedLevelPage(securityLevelSubset, from, rows, directSort, values.length) : undefined;
  const readRows = (projection: string[], ctes = from, pageRows = rows, sortKeys = directSort) =>
    sortColumns.readRows(projection, ctes, pageRows, sortKeys);
  const {orderedPage, catalogueOrder, partitions, wholeScan, heapLabelExclusion, projectWhere} = indexedPagePlan({
    scope, anchoredId, projectTarget, selectedProjects, sort, countPartition, ast, catalog, neverMatches,
    keyCandidates, seed, textHits, sortJoins, setSort, directSort, matchRows, rows, from,
  });
  // With stale statistics a live-only index can mask the per-project bound.
  const positiveLabelFilter = requiredPredicates.some(node => ['=', 'IN'].includes(node.operator) &&
    !node.values.some(emptyOperand) && definitionAt(node.field)?.expression === 'i.labels');
  // The unindexed updated timestamp uses one bounded sort across the visible rows.
  const {sortPartitions, groupedParentSort} = updatedOnly || afterMatching || pendingJoins.set ? {} : groupedPagePlan({
    parentsByIds: related ? undefined : scope.byIssueIds, countOnly, sort, sortJoins, joins, seed, setSort,
    neverMatches, heapLabelExclusion, partitions, keyCandidates, orderedPage, orderedFields, order, projectKeys,
    projectRows: scope.forProject && !fallbackAggregate ? {
      selection: projectList, visibility: scope.forProject, preferFullIndex: positiveLabelFilter, visibleInProjects: scope.forProjects,
      predicate: partitionProjectFilter ? where.replace(partitionProjectFilter, 'TRUE') : where,
    } : undefined,
    directSort, pageSourceRows, where, pageRows, projectWhere, pageFrom, matchRows, readRows,
  });
  const countCatalogue = !!countPartition && !!partitions && !keyCandidates && !seed && !joins.size;
  // A label complement has no positive index condition. Apply its cheap row
  // predicate inside the visibility scope so unmatched issues need no grant lookup.
  const labelScope = heapLabelExclusion &&
    (anchoredId ? scope.forMatchingRows?.(where, anchoredId) : scope.rowsMatching?.(where));
  const labelFrom = labelScope ? scopedRows(labelScope) : undefined;
  const searchRows = labelFrom ? matchRows(sortJoins, sourceRows, 'TRUE') : pageRows;
  // The updated index can share compact visibility with the count even if the
  // page needs the heap. Other orders keep their existing count source.
  const countSource = documentFrom ?? (updatedOnly && !needsRelatedIssues ? compactFrom : undefined);
  const countFrom = labelFrom ?? (!keyCandidates && !seed && joinsParentKeys ? from : countSource ?? from);
  const countSql = (scalar?.with ?? countFrom) + 'SELECT count(*)::int AS count' +
    (scalar?.matches ?? (labelFrom ? matchRows(undefined, sourceRows, 'TRUE') : matches)) + projectWhere;
  const viewedPrefixSql = documentFrom && sortActor && !seed && !keyCandidates && joins.size === 0 && !leadingField?.quoted &&
    leadingField?.name === lastViewedField && ast.order.length === 1 && leadingSort?.direction === 'desc' && leadingSort.nulls === 'last'
    ? documentFrom + recentViewedPrefix('(SELECT id FROM sort_actor)', matches) : undefined;
  const reuseMatches = !keyCandidates && !orderedPage && !sortPartitions &&
    Boolean(afterMatching || heapLabelExclusion || joins.size || seed?.batchIds || sortJoins.size || setSort.length);
  const batchedMatches = (ctes = labelFrom ?? pageFrom, matches = searchRows) =>
    countedMatchPage(ctes,readRows(['i.id'], '', matches));
  const batchPage = afterMatching ? sortColumns.matchedPage(labelFrom ?? pageFrom, searchRows)
    : reuseMatches ? batchedMatches() : undefined;
  // The counter lookup also supplies a known project ID for the bitmap scan.
  const smallProjectFrom = orderedPage && anchor && !catalogueOrder && scope.forProject &&
    scopedRows(scope.forProject('$' + (values.length + 1) + '::uuid'));
  const selectOrdered = (predicate?: string) =>
    sortColumns.readSortedRows(true, orderedFrom, predicate ? rows + ' AND (' + predicate + ')' : rows);
  const customValueLookupProbe = hasCustomOrder && (afterMatching || customValuePredicate) && !customSortScope && !keyCandidates && projectIds
    ? probeCustomSortCandidates(projectIds, scope.sql, peopleRestrictions, values) : undefined;
  const rowPredicate = !seed && !joins.size && !otherCtes.trim() && !/\bp\.|\bvisible\b/.test(where) ? where : undefined;
  return {
    selectProjects,
    anchoredProject: anchor, hasProjectFilter: Boolean(projectTarget || selectedProjects), hasFilter: Boolean(ast.where),
    exactKeys: Boolean(keyCandidates),
    requiredIssueText,
    uniformLevel,
    indexedScalarOrder: scalar,
    withCondition: appendTqlCondition(source, ast.orderOffset),
    selectMatches: (projection: string) => from + 'SELECT ' + projection + matches,
    selectCompactMatches: documentFrom ? (projection: string) => documentFrom + 'SELECT ' + projection + matches : undefined,
    ...boundedMatchSelector(scope, !keyCandidates && !seed && !fallbackAggregate && !needsRelatedIssues, scopedRows,
      batchIds && seed && !fallbackAggregate && !needsRelatedIssues ? {
        idsSql: from + 'SELECT DISTINCT issue_id FROM (' + seed.sql + ') query_batch_ids',
        rows: (predicate, relation, scan) => intersectBoundedBatch(scope, scopedRows, predicate, relation, scan)} : undefined,
      from, matches, rowPredicate, probe.labels(ast.where), Boolean(keyCandidates)),
    selectCandidateMatches: (projection: string, candidateTable: string) =>
      scopedRows(`SELECT scoped.* FROM (${scope.sql}) scoped
        WHERE scoped.id=ANY(ARRAY(SELECT id FROM ${candidateTable}))`) + 'SELECT ' + projection + matches + ' AND i.id IN (SELECT id FROM ' + candidateTable + ')',
    // Predicates rooted entirely in i can share the board's existing issue
    // scan. A rule requiring another relation uses the regular match plan.
    rowPredicate,
    sql: selectOrdered(),
    selectOrdered,
    customValueLookupProbe,
    pageSql: countWithPage || countPageMatches || textHits.length || ast.order.length || joins.size
      ? sortColumns.readSortedRows(false, labelFrom ?? pageFrom, searchRows) : undefined,
    updatedPageWithCount: updatedOnly
      ? sortColumns.readRows(['i.id','count(*) OVER ()::int AS matched'],labelFrom ?? pageFrom,searchRows) : undefined,
    orderedPage,
    keyedJoinProbe: pendingJoins.probe(scopedRows, scope, values, anchoredId),
    setJoinInCount,
    viewedPrefixSql,
    indexedLookups,
    matchedSort: afterMatching,
    bitmapSort: afterMatching && (customSortScope === 'wide' || customSortScope === 'people'),
    projectPage: sortPartitions,
    batchPage,
    smallProjectPage: smallProjectFrom && anchor
      ? smallProjectPage(anchor, smallProjectFrom, rows, matches, batchedMatches) : undefined,
    // Cursor signatures keep the original query and sort semantics across the projection upgrade.
    cursorContext: documentFrom ? sortColumns.readSortedRows(false, from, rows) : undefined,
    legacyUpdatedOrder,
    // Read a batched text hit set in heap-block order. With stale statistics
    // the array is estimated as a handful of IDs even for a frequent term.
    bitmapPage: !!seed?.batchIds || bitmapPage && !seed,
    indexedCandidates: !!seed?.batchIds,
    countCatalogue, indexedHistoryPage,
    countSql,
    countUpToSql: (limit: number) => (documentFrom ?? from) +
      'SELECT count(*)::int AS count FROM (SELECT 1' + matches + ' LIMIT ' + limit + ') bounded_matches',
    // A seeded query probes visibility by ID for each candidate. Keep point
    // lookups available even when a single scan has to produce an exact count.
    // Parent keys walk the parent index in order, one seek per parent.
    indexedPage: pendingJoins.keyed || !!keyCandidates || indexedHistoryPage || compactRelatedIssues ||
      joinsParentKeys && !(sortPartitions && groupedParentSort) || parentKeySet ||
      Boolean(seed && !seed.batchIds),
    values,
    heapProject: pendingJoins.keyed || fallbackAggregate && !fullLegacyHistory ? undefined : heapProject,
    heapLabelExclusion,
    fallbackAggregate,
    fullLegacyHistory,
    denseFallback: false,
    wholeScan,
    countPageMatches,
    order,
    checks,
    pluginCalls:[...pluginCalls.values()],
    textHits,
    usesTextIndex,
    calendarSettings,
    readerId:actorId,
    guestId: guest ? actorId : undefined,
  };
}
