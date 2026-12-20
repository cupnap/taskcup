import {isCustomTextField, isVersionCustomField, type CustomFieldKind} from '@taskcup/shared';
import {withdrawnDefinition} from './withdrawals';
import {selectablePerson} from '../../core/selectable-people';
import {queryMembersSql, registerQueryFieldProvider, type QueryField, type QueryFieldPredicate, type QueryValueRule} from '../query';
import {versionFunctions, versionOperand, versionOperators} from '../releases';
import {currentOptionNames} from './option-names';
import {definitionColumns} from './registry';
import {richSearchText} from './validation';
import {
  current, fieldKind, fieldRows, inContext, isList, isPerson, isSelection, matchingValues, projectIds,
  restrictValues, scopeDefinition, sqlId, storage, type Definition,
} from './query-context';
import {
  fieldNamesAlias, fieldValueAlias, listNamesJoin, listValueRows, projectedValue, referenceNames, sortBoundaryTypes, sorting,
  suggestionRows, versionValueRows, versionValuesJoin, withoutVersionsAccess,
} from './query-values';

type Operand = QueryFieldPredicate['operands'][number];
type Operator = QueryFieldPredicate['operator'];
const equality = ['=', '!=', 'IN', 'NOT IN'] as const;
const comparisons = ['>', '>=', '<', '<='] as const;
const substring = ['~', '!~'] as const;
const empty = ['IS EMPTY', 'IS NOT EMPTY'] as const;
const history = ['WAS', 'CHANGED'] as const;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const decimal = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i;

function operators(kind: CustomFieldKind): readonly Operator[] {
  if (isVersionCustomField(kind)) return versionOperators;
  const typed = kind === 'number' || kind === 'date' || kind === 'datetime'
    ? comparisons
    : kind === 'text' || kind === 'textarea' || kind === 'url' || kind === 'readonly' ? substring : [];
  return [...equality, ...typed, ...empty, ...history];
}

function peopleRule(fields: Definition[]): QueryValueRule {
  return {person: {
    active: true,
    visible: (issues, person) => `SELECT FROM (${issues}) i WHERE ${or(fields.map(field => {
      const col = 'v.' + storage(field);
      return current(field, field.kind === 'user' ? col + '=' + person : col + ' @> ARRAY[' + person + '::text]');
    }))}`,
  }};
}

type Match = {current: (col: string) => string; prior: (json: string) => string; constant?: string};
function scalar(param: string, type: string, cmp: string, prefix = false): Match {
  return {
    current: (col) => (prefix ? 'left(' + col + ',256)=left(' + param + ',256) AND ' : '') + col + cmp + param,
    prior: (json) => json + '=to_jsonb(' + param + '::' + type + ')',
    constant: cmp === '=' ? param : undefined,
  };
}
function anyMatch(field: Definition, c: QueryFieldPredicate, operand: Operand, cmp: string): Match | undefined {
  const {text} = operand.token;
  const {kind} = field;
  if (isVersionCustomField(kind)) {
    const selected = 'SELECT id::text FROM (' + versionOperand(c, operand, true) + ') matching_versions';
    const list = kind === 'versions';
    return {
      current: col => list ? col + ' && ARRAY(' + selected + ')' : 'left(' + col + ',256) IN (' + selected + ')',
      prior: json => list ? json + ' ?| ARRAY(' + selected + ')' : '(' + json + " #>> '{}') IN (" + selected + ')',
    };
  }
  if (kind === 'date' || kind === 'datetime') {
    const type = kind === 'date' ? 'date' : 'timestamptz';
    const date = '(' + c.date(operand) + ')';
    const param = date + '::' + type;
    const day = kind === 'datetime' && !operand.args && /^\d{4}-\d{2}-\d{2}$/.test(text);
    const condition = (col: string) => day && cmp === '='
      ? '(' + col + '>=' + date + ' AND ' + col + '<' + date + "+interval '1 day')"
      : col + cmp + param;
    return {
      current: condition,
      prior: (json) => {
        const value = '(' + json + " #>> '{}')";
        return "CASE WHEN pg_input_is_valid(" + value + ",'" + type + "') THEN " +
          condition(value + '::' + type) + ' ELSE FALSE END';
      },
      constant: cmp === '=' && !day ? param : undefined,
    };
  }
  if (isPerson(kind)) {
    if (operand.args?.length === 1 && text.toLowerCase() === 'membersof' && (c.operator === 'IN' || c.operator === 'NOT IN')) {
      const members = queryMembersSql(operand.args[0]!.text,c);
      const ids = 'SELECT person.user_id::text FROM (' + members + ') person';
      return {
        current: col => kind === 'user' ? col + ' IN (' + members + ')' : col + ' && ARRAY(' + ids + ')',
        prior: json => kind === 'user' ? '(' + json + " #>> '{}') IN (" + ids + ')' : json + ' ?| ARRAY(' + ids + ')',
      };
    }
    const self = operand.args?.length === 0 && text.toLowerCase() === 'currentuser';
    if (operand.args && !self) return undefined;
    const value = self ? c.currentUserId : text;
    const param = c.bind(uuid.test(value) ? value.toLowerCase() : value);
    if (uuid.test(value)) return kind === 'user'
      ? scalar(param + '::uuid', 'uuid', cmp)
      : {current: (col) => col + ' @> ARRAY[' + param + '::text]', prior: (json) => json + ' ? ' + param + '::text'};
    const users = 'FROM users u WHERE ' + selectablePerson('u') + ' AND u.name=' + param;
    return {
      current: (col) => kind === 'user'
        ? col + ' IN (SELECT u.id ' + users + ')'
        : col + ' && ARRAY(SELECT u.id::text ' + users + ')',
      prior: (json) => 'EXISTS(SELECT ' + users + ' AND ' +
        (kind === 'user' ? json + '=to_jsonb(u.id::text)' : json + ' ? u.id::text') + ')',
    };
  }
  if (kind === 'project' || kind === 'group' || kind === 'groups') {
    if (operand.args) return undefined;
    const param = c.bind(text);
    const ref = kind === 'project'
      ? 'FROM projects ref WHERE ref.id IN (' + projectIds(c.allowedProjects) + ')'
      : 'FROM permission_groups ref WHERE TRUE';
    const byKey = kind === 'project' ? ' OR ref.key=upper(' + param + ')' : '';
    const ids = '(SELECT ref.id::text ' + ref + ' AND (ref.id::text=lower(' + param + ') OR ref.name=' + param + byKey + '))';
    return isList(kind)
      ? {current: (col) => col + ' && ARRAY' + ids, prior: (json) => json + ' ?| ARRAY' + ids}
      : {current: (col) => col + ' IN ' + ids, prior: (json) => '(' + json + " #>> '{}') IN " + ids};
  }
  const choice = operand.args && text.toLowerCase() === 'choiceoption' && (c.operator === 'IN' || c.operator === 'NOT IN');
  if (isSelection(kind) && kind !== 'cascade' && (!operand.args || choice)) {
    const options = c.operator === 'WAS' ? [...field.options, ...field.formerOptions] : field.options;
    const args = choice ? operand.args! : [operand.token];
    if (!args.length) return undefined;
    const matched = args.map(({text: value}) => {
      const names = options.filter(({name}) => name === value);
      const ids = options.filter(({id}) => id === value.toLowerCase());
      return (choice ? (names.length ? names : ids) : (ids.length ? ids : names)).map(({id}) => id);
    });
    if (matched.some((options) => !options.length)) return undefined;
    const param = c.bind([...new Set(matched.flat())]) + '::text[]';
    return isList(kind)
      ? {current: (col) => col + ' && ' + param, prior: (json) => json + ' ?| ' + param}
      : {current: (col) => 'length(' + col + ')=36 AND ' + col + '=ANY(' + param + ')', prior: (json) => '(' + json + " #>> '{}')=ANY(" + param + ')'};
  }
  if (kind === 'cascade' && !operand.args) {
    const options = c.operator === 'WAS' ? [...field.options, ...field.formerOptions] : field.options;
    const choices = options.filter(({id, name}) => id === text.toLowerCase() || name === text);
    if (!choices.length) return undefined;
    const param = c.bind(choices.map(({id}) => id)) + '::text[]';
    return {current: (col) => col + ' && ' + param, prior: (json) => json + ' ?| ' + param};
  }
  if (operand.args) return undefined;
  if (kind === 'number') {
    const n = Number(text);
    return decimal.test(text) && Number.isFinite(n)
      ? scalar(c.bind(n) + '::double precision', 'double precision', cmp)
      : undefined;
  }
  if (cmp === 'ILIKE') {
    const pattern = (value: string) => c.bind('%' + value.replace(/[\\%_]/g, '\\$&') + '%');
    const literal = pattern(text);
    // Scalar values retain every character. Imported rich values keep their
    // visible text in text_value, including when inline markup spans words.
    const projected = isCustomTextField(kind) && richSearchText(text);
    if (projected && projected !== text) {
      const visible = pattern(projected);
      return {current: col => '(' + col + ' ILIKE ' + literal +
        " OR (jsonb_typeof(v.value)='object' AND " + col + ' ILIKE ' + visible + '))', prior: () => 'FALSE'};
    }
    return {current: col => col + ' ILIKE ' + literal, prior: () => 'FALSE'};
  }
  const param = c.bind(text) + '::text';
  if (kind === 'labels')
    return {current: (col) => col + ' @> ARRAY[' + param + ']', prior: (json) => json + ' ? ' + param};
  return scalar(param, 'text', cmp, c.operator !== '!=' && c.operator !== 'NOT IN');
}

function previous(field: Definition, where: string, match?: (json: string) => string, byActor = false) {
  const key = "'customFields." + field.id + "'";
  // Older edits used a shared key and a serialized array; modern edits have one key per field.
  const items = (col: string) =>
    "jsonb_array_elements(CASE WHEN jsonb_typeof(h." + col + ")='string' THEN (h." + col +
    " #>> '{}')::jsonb ELSE '[]'::jsonb END)";
  const value = isCustomTextField(field.kind) ? "coalesce(e->'textProjection',e->'value')" : "e->'value'";
  const snapshot = (col: string) => 'EXISTS(SELECT FROM ' + items(col) +
    " e WHERE e->>'id'='" + field.id + "'" +
    (match ? " AND (" + match(value) + ')' : '') + ')';
  const snapshots = byActor ? snapshot('new_value') : '(' + snapshot('old_value') + ' OR ' + snapshot('new_value') + ')';
  const condition = match
    ? "h.field IN (" + key + ",'customFields') AND " + snapshots
    : '(h.field=' + key + " OR (h.field='customFields' AND " + snapshots + '))';
  return '(' + inContext(field) + ' AND i.id IN (WITH history_matches AS MATERIALIZED (' +
    'SELECT h.issue_id FROM issue_history h WHERE ' + condition + where + ') SELECT issue_id FROM history_matches))';
}

function or(sql: string[]) {
  return '(' + (sql.join(' OR ') || 'FALSE') + ')';
}
function cascadeMatch(field: Definition, c: QueryFieldPredicate, operand: Operand) {
  const args = operand.args!;
  if (field.kind !== 'cascade' || !['IN','NOT IN'].includes(c.operator) || args.length < 1 || args.length > 2) return;
  const [parent, child] = args;
  const none = (arg: NonNullable<Operand['args']>[number]) => arg.kind === 'word' && arg.text.toLowerCase() === 'none';
  if (none(parent!)) {
    if (child && !none(child)) return;
    return {sql: '(' + inContext(field) + ' AND NOT ' + current(field, undefined, c.pageIssueIds, c.preferValueLookups) + ')',
      includesEmpty: true};
  }
  const parents = field.options.filter(({id, name, parentId}) => !parentId &&
    (name === parent!.text || id === parent!.text.toLowerCase())).map(({id}) => id);
  if (!parents.length) return;
  const parentIds = c.bind(parents) + '::text[]';
  let condition = 'v.list_value && ' + parentIds + ' AND v.list_value[1]=ANY(' + parentIds + ')';
  const fixedIds = parents.length === 1 && child ? ['(' + parentIds + ')[1]'] : [];
  if (child && none(child)) condition += ' AND v.list_value[2] IS NULL';
  else if (child) {
    const children = field.options.filter(({id, name, parentId}) => parentId && parents.includes(parentId) &&
      (name === child.text || id === child.text.toLowerCase())).map(({id}) => id);
    if (!children.length) return;
    const childIds = c.bind(children) + '::text[]';
    condition += ' AND v.list_value[2]=ANY(' + childIds + ')';
    if (fixedIds.length && children.length === 1) fixedIds.push('(' + childIds + ')[1]');
    else fixedIds.length = 0;
  }
  const constant = fixedIds.length ? `ARRAY(
    SELECT option.name FROM unnest(ARRAY[${fixedIds.join(',')}]) WITH ORDINALITY chosen(id,position)
    JOIN (${currentOptionNames('= ' + sqlId(field.id))}) option USING(id) ORDER BY chosen.position
  )` : undefined;
  return {sql: current(field, condition, c.pageIssueIds, c.preferValueLookups), includesEmpty: false, condition, constant};
}

function joinOrderedMatch(field: Definition, c: QueryFieldPredicate, condition: string, seed = false) {
  if (!c.addOrderedJoin || c.preferValueLookups || isVersionCustomField(field.kind)) return false;
  const names = referenceNames(field, c.allowedProjects);
  if (names && (!seed || isList(field.kind))) return false;
  const alias = fieldValueAlias(field);
  const rows = `SELECT v.issue_id,v.${storage(field)} FROM ${fieldRows(field)} AND ${restrictValues(condition,c.pageIssueIds)}`;
  // An indexed equality can provide the candidate IDs and their sort values
  // from the same scan, before applying the normal issue and field visibility.
  const relation = seed && c.withRelation('query_ordered_' + alias, () => rows);
  return c.addOrderedJoin(field.id, `JOIN ${relation || '(' + rows + ')'} ${alias}
    ON ${alias}.issue_id=i.id AND ${inContext(field)}`, relation ? 'SELECT issue_id FROM ' + relation : undefined);
}

function filter(fields: Definition[], c: QueryFieldPredicate) {
  const {operator, operands} = c;
  const compatible = fields.filter(({kind}) => operators(kind).includes(operator));
  if (!compatible.length) c.invalid('fieldOperator');
  const versionOnly = compatible.every(field => isVersionCustomField(field.kind));
  const visible = (sql: string) => versionOnly ? withoutVersionsAccess(sql, c.allowedProjects) : sql;
  const permitted = (field: Definition, sql: string) => !versionOnly && isVersionCustomField(field.kind)
    ? withoutVersionsAccess(sql, c.allowedProjects) : sql;
  const readableProjectRefs = () => 'ARRAY(SELECT id::text FROM (' + projectIds(c.allowedProjects) + ') refs)';
  const visibleReference = (sql: string) => sql + '=ANY(' + readableProjectRefs() + ')';
  const presentValue = (field: Definition) => field.kind === 'project'
    ? 'v.text_value IS NOT NULL AND length(v.text_value)=36 AND ' + visibleReference('v.text_value')
    : 'v.' + storage(field) + ' IS NOT NULL';
  const hasValue = (field: Definition, condition: string) => current(field, condition, c.pageIssueIds, c.preferValueLookups);
  function indexedCurrent(field: Definition, condition: string) {
    if (!c.seedCandidates || c.preferValueLookups || compatible.length !== 1) return hasValue(field, condition);
    c.seedCandidates(matchingValues(field, condition));
    return inContext(field);
  }
  const exists = () => or(compatible.map(field => permitted(field, hasValue(field, presentValue(field)))));
  const isEmpty = operands[0]?.token.kind === 'word' && !operands[0].args &&
    operands[0].token.text.toUpperCase() === 'EMPTY';
  const historyWhere = c.historyFilter ? ' AND ' + c.historyFilter : '';

  if (operator === 'CHANGED') {
    return visible(or(compatible.map(field => permitted(field, previous(field, historyWhere,
      field.kind === 'project' ? json => visibleReference('(' + json + " #>> '{}')") : undefined)))));
  }
  if (operator === 'IS EMPTY' || ((operator === '=' || operator === '!=') && isEmpty))
    return visible((operator === '!=' ? '' : 'NOT ') + exists());
  if (operator === 'IS NOT EMPTY' && compatible.length === 1)
    return visible(indexedCurrent(compatible[0]!, presentValue(compatible[0]!)));
  if (operator === 'IS NOT EMPTY') return visible(exists());
  if (operator === 'WAS' && isEmpty)
    return visible('(' + (c.historyFilter ? '' : 'NOT ' + exists() + ' OR ') + or(compatible.map(field =>
      permitted(field, previous(field, historyWhere, json => json + " IN ('null','[]','\"\"')", c.historyByActor)))) + ')');

  const negative = operator === '!=' || operator === 'NOT IN' || operator === '!~';
  const cmp = operator === '~' || operator === '!~' ? 'ILIKE'
    : comparisons.some((op) => op === operator) ? operator : '=';
  let includesEmpty = false;
  const singleNegative = negative && !c.negated && compatible.length === 1;
  const excluded: string[] = [];
  const reuseOrderedValues = c.preferValueLookups ? undefined : c.addOrderedJoin;
  const versionOrder = reuseOrderedValues && !negative && operator !== 'WAS' && fields.length === 1 &&
    isVersionCustomField(fields[0]!.kind) ? fields[0] : undefined;
  const versionConditions: string[] = [];
  const person = compatible.every(({kind}) => isPerson(kind)) ? peopleRule(compatible) : undefined;
  const matches = operands.map((operand) => {
    if (operand.args && operand.token.text.toLowerCase() === 'cascadeoption') {
      const conditions = compatible.flatMap((field) => {
        const match = cascadeMatch(field, c, operand);
        if (!match) return [];
        includesEmpty ||= match.includesEmpty;
        if (operator === 'IN' && compatible.length === 1 && operands.length === 1) {
          if (match.constant) c.constantSortValue?.(field.id, match.constant);
          if (match.condition) c.restrictSortValues?.(field.id, match.condition);
        }
        if (singleNegative && match.condition) excluded.push(match.condition);
        return [match.sql];
      });
      if (!conditions.length) c.invalid('fieldFunction', operand);
      return or(conditions);
    }
    if (!operand.args && person) c.checkValue(operand, person);
    const candidates = compatible.flatMap((field) => {
      const match = anyMatch(field, c, operand, cmp);
      if (!match) return [];
      const condition = match.current('v.' + storage(field));
      if (operator === '~' && fields.length === 1 && operands.length === 1 && joinOrderedMatch(field,c,condition))
        return ['TRUE'];
      if (operator === '=' && compatible.length === 1 && operands.length === 1) {
        const fixed = referenceNames(field, c.allowedProjects) ? undefined : match.constant;
        if (fixed) c.constantSortValue?.(field.id, fixed);
        else if (fields.length === 1 && joinOrderedMatch(field, c, condition, true)) return ['TRUE'];
      }
      if (!negative && operator !== 'WAS' && compatible.length === 1 && operands.length === 1 &&
          (isList(field.kind) || isVersionCustomField(field.kind) || referenceNames(field, c.allowedProjects)))
        c.restrictSortValues?.(field.id, condition);
      if (versionOrder) versionConditions.push(condition);
      if (reuseOrderedValues && !versionOrder && !negative && operator !== 'WAS' && fields.length === 1 && operands.length === 1) {
        const alias = fieldNamesAlias(field);
        const names = isList(field.kind) && referenceNames(field, c.allowedProjects);
        const relation = names && c.withRelation('query_list_' + alias, () =>
          listValueRows(field, restrictValues(condition, c.pageIssueIds)));
        if (names && relation && reuseOrderedValues(field.id,
          listNamesJoin(field, names, alias, 'SELECT issue_id,list_value FROM ' + relation), 'SELECT issue_id FROM ' + relation))
          return [alias + '.issue_id IS NOT NULL'];
      }
      if (singleNegative) excluded.push(condition);
      const currentMatch = permitted(field, !versionOrder && !negative && operator !== 'WAS' && operands.length === 1
        ? indexedCurrent(field, condition) : hasValue(field, condition));
      if (operator !== 'WAS') return [currentMatch];
      const historical = permitted(field, previous(field, historyWhere, match.prior, c.historyByActor));
      return c.historyFilter ? [historical] : [currentMatch, historical];
    });
    if (!candidates.length) c.invalid(
      operand.args ? 'fieldFunction' : compatible.every(({kind}) => kind === 'number') ? 'number' : 'unknownValue',
      operand,
    );
    return or(candidates);
  });
  if (versionOrder && versionConditions.length === operands.length) {
    const alias = fieldNamesAlias(versionOrder);
    const relation = c.withRelation('query_version_' + alias, () =>
      versionValueRows(versionOrder, restrictValues(or(versionConditions), c.pageIssueIds)));
    if (reuseOrderedValues?.(versionOrder.id, versionValuesJoin(versionOrder, c.allowedProjects, alias, relation),
      'SELECT DISTINCT issue_id FROM ' + relation))
      return alias + '.issue_id IS NOT NULL';
  }
  if (singleNegative && !includesEmpty) {
    const field = compatible[0]!;
    const condition = presentValue(field) + ' AND ' + or(excluded) + ' IS NOT TRUE';
    if (fields.length === 1 && joinOrderedMatch(field,c,condition)) return 'TRUE';
    return visible(indexedCurrent(field, condition));
  }
  const matched = or(matches);
  if (operator === 'WAS') return visible(matched);
  const present = () => includesEmpty ? or(compatible.map(inContext)) : exists();
  if (c.negated) return visible('(CASE WHEN ' + present() + ' THEN ' + (negative ? 'NOT ' : '') + matched + ' END)');
  return visible(negative ? '(' + present() + ' AND NOT ' + matched + ')' : matched);
}

function queryField(fields: Definition[]): QueryField {
  const versionFields = fields.filter(field => isVersionCustomField(field.kind));
  const suggestions = fields.flatMap(field => isVersionCustomField(field.kind) ? [] : suggestionRows(field) ?? []);
  const kinds = new Set(fields.map(({kind}) => fieldKind(kind)));
  const sort = sorting(fields);
  // Fallback value suggestions need text even when the sort keys are typed.
  const expression = versionFields.length === fields.length ? 'i.id::text'
    : sort.length === 1 ? sort[0]! : 'coalesce(' + sort.slice(1).map(value => value + '::text').join(',') + ')';
  return {
    kind: kinds.size === 1 ? [...kinds][0]! : 'string',
    arraySort: fields.some(field => isList(field.kind) || isVersionCustomField(field.kind)),
    sortBoundaryTypes: sortBoundaryTypes(fields),
    customFieldBindings: () => fields.map(({id,name,projectIds}) => ({id,name,projectIds})),
    expression,
    sort: (allowed, {constraints, addJoin, addMatchJoin, matchedValues}) => {
      // Reuse a mandatory predicate's existing sort key or joined values.
      const selected = fields.length === 1 ? constraints(fields[0]!.id) : undefined;
      if (selected?.constant) return selected.constant;
      if (selected?.joined) return sorting(fields, {allowed, addJoin, joined: true});
      const parts = sorting(fields, {
        allowed, matched: matchedValues, addJoin: addMatchJoin,
      });
      return parts.map(part => part === 'p.key' ? part : {matched: part});
    },
    ...(fields.length === 1 ? {
      column: {
        expression: (allowed, {withRelation}) => projectedValue(fields[0]!, allowed, (name, sql) => withRelation(name, () => sql)),
        date: fields[0]!.kind === 'date' ? 'day' : fields[0]!.kind === 'datetime' ? 'time' : undefined,
        projectKey: fields[0]!.ownerProjectKey ?? undefined,
      },
    } : {}),
    ...(versionFields.length && {completionFunctions: versionFunctions(true)}),
    operators: [...new Set(fields.flatMap(({kind}) => operators(kind)))],
    countPageMatches: true,
    heapPage: true,
    heapOrder: fields.every(field => field.kind === 'select'),
    compactRows: true,
    fallbackPageColumns: ['type_id'],
    predicate: (context) => filter(fields, context),
    suggestions: fields.some(({kind}) => kind === 'project' || isVersionCustomField(kind) || isPerson(kind))
      ? (allowed, {guestScope}) => fields.flatMap((field) => suggestionRows(field, allowed, guestScope) ?? []).join(' UNION ALL ')
      : suggestions.length ? suggestions.join(' UNION ALL ') : undefined,
  };
}

function scopedField(fields: Definition[]): QueryField {
  const query = queryField(fields);
  return {
    ...query,
    forProjects(projects, types) {
      const allowed = fields.flatMap((field) => scopeDefinition(field, projects, types));
      if (!allowed.length) return undefined;
      return queryField(allowed);
    },
  };
}

registerQueryFieldProvider(async (client) => {
  const {rows} = await client.query<Definition & {closed: boolean}>(
    `SELECT ${definitionColumns},${withdrawnDefinition('customfield_definitions')} AS closed,
     (SELECT p.key FROM projects p WHERE p.id=customfield_definitions.owner_project_id) AS "ownerProjectKey",
     ARRAY(
       SELECT DISTINCT t.project_id FROM issue_types t WHERE t.id=ANY(customfield_definitions.type_ids)
     ) AS "typeProjects",coalesce((
       SELECT jsonb_agg(jsonb_build_object('id',a.option_id,'name',a.name,
         'projectIds',coalesce(a.project_ids,customfield_definitions.project_ids),
         'typeIds',coalesce(a.type_ids,customfield_definitions.type_ids),
         'typeProjects',ARRAY(SELECT DISTINCT t.project_id FROM issue_types t
            WHERE t.id=ANY(coalesce(a.type_ids,customfield_definitions.type_ids)))))
       FROM customfield_option_names a WHERE a.field_id=customfield_definitions.id
     ),'[]'::jsonb) AS "formerOptions",coalesce((
       SELECT jsonb_agg(jsonb_build_object('projectIds',c.project_ids,'typeIds',c.type_ids,'options',c.options,
         'typeProjects',ARRAY(SELECT DISTINCT t.project_id FROM issue_types t WHERE t.id=ANY(c.type_ids))))
       FROM customfield_contexts c WHERE c.field_id=customfield_definitions.id
     ),'[]'::jsonb) AS contexts FROM customfield_definitions WHERE kind<>'hidden-switch' ORDER BY id`,
  );
  const names = new Map<string, Definition[]>();
  const group = (definition: Definition) => {
    const key = definition.name.toLowerCase();
    const definitions = names.get(key) ?? [];
    definitions.push(definition);
    names.set(key, definitions);
  };
  rows.filter(({closed}) => !closed).forEach(group);
  const open = new Set(names.keys());
  rows.filter(({closed, name}) => closed && !open.has(name.toLowerCase())).forEach(group);
  return [
    // A stored query by a closed field finds nothing instead of failing. Nothing offers the field.
    ...rows.map(({closed, ...field}) => ({name: 'cf[' + field.id + ']', ...closed ? {closed} : {label: field.name}, ...scopedField([field])})),
    ...[...names].map(([key, group]) => ({name: group[0]!.name, quoted: true, ...!open.has(key) && {closed: true}, ...scopedField(group)})),
  ];
});
