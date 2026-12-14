import {isVersionCustomField} from '@taskcup/shared';
import {selectablePerson} from '../../core/selectable-people';
import {versionProjectAccess, versionSuggestions} from '../releases';
import {customFieldStorage} from './registry';
import {currentOptionNames} from './option-names';
import type {QueryMatchedValues} from '../query';
import {
  fieldKind, fieldRows, inContext, isList, isPerson, isSelection, projectIds, sqlId, storage,
  type Definition, type ProjectsScope,
} from './query-context';

type SortJoin = (sql: string) => void;

export function referenceNames(field: Definition, allowed?: ProjectsScope) {
  if (isSelection(field.kind)) return currentOptionNames('= ' + sqlId(field.id));
  if (isPerson(field.kind)) return 'SELECT id::text AS id,name FROM users';
  if (field.kind === 'group' || field.kind === 'groups') return 'SELECT id::text AS id,name FROM permission_groups';
  if (field.kind === 'project' && allowed)
    return 'SELECT p.id::text AS id,p.name FROM projects p WHERE p.id IN (' + projectIds(allowed) + ')';
}

function versionData(field: Definition, projection: string) {
  const col = storage(field);
  const assigned = field.kind === 'version' ? `id=selected.${col}::uuid` : `id=ANY(selected.${col}::uuid[])`;
  return `(SELECT ${projection} FROM (
      SELECT ${col} FROM customfield_values v
      WHERE v.field_id=${sqlId(field.id)} AND v.issue_id=i.id AND ${inContext(field)} LIMIT 1
    ) selected CROSS JOIN LATERAL (
      SELECT name,position FROM release_versions WHERE ${assigned} AND project_id=i.project_id OFFSET 0
    ) versions)`;
}
export function withoutVersionsAccess(sql: string, allowed: ProjectsScope) {
  return '(CASE WHEN ' + versionProjectAccess(allowed) + ' THEN (' + sql + ') END)';
}

export function projectedValue(field: Definition, allowed?: ProjectsScope, addLookup?: (name: string, sql: string) => void) {
  if (isVersionCustomField(field.kind))
    return allowed ? withoutVersionsAccess(versionData(field, "string_agg(versions.name, ', ' ORDER BY versions.position)"), allowed) : 'NULL::text';
  const names = referenceNames(field, allowed);
  const col = storage(field);
  let source: string | undefined;
  if (names && addLookup) {
    source = 'cf_lookup_' + field.id.replaceAll('-', '');
    addLookup(source, names);
  } else if (names) source = '(' + names + ')';
  const value = source ? isList(field.kind)
    ? `ARRAY(SELECT n.name FROM unnest(v.${col}) WITH ORDINALITY item(id,position)
        JOIN ${source} n ON n.id=item.id ORDER BY ${field.kind === 'cascade' ? 'item.position' : 'n.name'})`
    : `(SELECT n.name FROM ${source} n WHERE n.id=v.${col}::text)`
    : field.kind === 'project' ? 'NULL::text' : 'v.' + col;
  return '(SELECT ' + value + ' FROM ' + fieldRows(field) + ' AND v.issue_id=i.id AND ' + inContext(field) + ')';
}

export function versionValueRows(field: Definition, filter?: string) {
  const fields = fieldRows(field);
  const restricted = filter ? ' AND (' + filter + ')' : '';
  if (field.kind === 'version') return `SELECT v.issue_id,r.project_id,ARRAY[r.position] AS positions
    FROM customfield_values v JOIN release_versions r ON r.id::text=v.text_value
    WHERE v.field_id=${sqlId(field.id)}${restricted}`;
  return `WITH stored AS MATERIALIZED (
      SELECT v.issue_id,v.list_value FROM ${fields} AND v.list_value IS NOT NULL${restricted}
    ), selections AS MATERIALIZED (
      SELECT DISTINCT list_value FROM stored
    ), positions AS (
      SELECT s.list_value,r.project_id,array_agg(r.position ORDER BY r.position) AS positions
      FROM selections s CROSS JOIN LATERAL unnest(s.list_value) item(id)
      JOIN release_versions r ON r.id::text=item.id GROUP BY s.list_value,r.project_id
    )
    SELECT normalized.* FROM (
      SELECT stored.issue_id,positions.project_id,positions.positions
      FROM stored FULL JOIN positions USING(list_value) OFFSET 0
    ) normalized WHERE normalized.issue_id IS NOT NULL AND normalized.project_id IS NOT NULL`;
}

export function versionValuesJoin(field: Definition, allowed: ProjectsScope, alias: string, source: string, join = 'LEFT JOIN') {
  return `${join} ${source} ${alias} ON ${alias}.issue_id=i.id AND ${alias}.project_id=i.project_id
    AND ${inContext(field)} AND ${versionProjectAccess(allowed)}`;
}

export function fieldNamesAlias(field: Definition) {
  return 'cfn_' + field.id.replaceAll('-', '');
}

export const listValueRows = (field: Definition, filter?: string) =>
  `SELECT v.issue_id,v.list_value FROM ${fieldRows(field)} AND v.list_value IS NOT NULL${filter ? ' AND (' + filter + ')' : ''}`;

// A relation with the stored rows lets the candidate IDs and the sort names share one read.
export function listNamesJoin(field: Definition, names: string, alias: string, rows: string, join = 'LEFT JOIN') {
  // Read the values once and translate each distinct selection once.
  return `${join} (
    WITH names AS MATERIALIZED (${names}), stored AS MATERIALIZED (
      ${rows}
    ), selections AS MATERIALIZED (
      SELECT DISTINCT list_value FROM stored
    ), labels AS (
      SELECT s.list_value,array_agg(n.name ORDER BY ${field.kind === 'cascade' ? 'item.position' : 'n.name'})
        FILTER (WHERE n.name IS NOT NULL) AS names
      FROM selections s CROSS JOIN LATERAL unnest(s.list_value) WITH ORDINALITY item(id,position)
      LEFT JOIN names n ON n.id=item.id GROUP BY s.list_value
    )
    SELECT stored.issue_id,coalesce(labels.names,'{}') AS labels FROM stored LEFT JOIN labels USING(list_value)
  ) ${alias} ON ${alias}.issue_id=i.id AND ${inContext(field)}`;
}

function sortValue(field: Definition, {allowed, addJoin, joined, matched}: CustomSort) {
  const valueAlias = fieldValueAlias(field);
  const nameAlias = fieldNamesAlias(field);
  const restriction = matched && 'v.issue_id=ANY(' + matched.issueIds + ')';
  const rows = matched?.rows ?? ((sql: string) => sql);
  const join = matched ? 'FULL JOIN' : 'LEFT JOIN';
  if (isVersionCustomField(field.kind)) {
    if (!joined) addJoin(versionValuesJoin(field, allowed, nameAlias, '(' + rows(versionValueRows(field, restriction)) + ')', join));
    return nameAlias + '.positions';
  }
  const names = referenceNames(field, allowed);
  const col = storage(field);
  const value = valueAlias + '.' + col;
  const scalar = names ? `((SELECT jsonb_object_agg(id,name) FROM (${names}) names)->>(${value})::text)` : value;
  if (joined) return names && isList(field.kind) ? nameAlias + '.labels' : scalar;
  const context = inContext(field);
  if (names && isList(field.kind)) {
    addJoin(listNamesJoin(field, names, nameAlias, rows(listValueRows(field, restriction)), join));
    return nameAlias + '.labels';
  }
  const stored = rows(`SELECT v.issue_id,v.${col} FROM ${fieldRows(field)}${restriction ? ' AND ' + restriction : ''}`);
  addJoin(`${join} (${stored}) ${valueAlias} ON ${valueAlias}.issue_id=i.id AND ${context}`);
  // Resolve each reference catalogue once, including project visibility.
  return scalar;
}

export function fieldValueAlias(field: Definition) {
  return 'cfv_' + field.id.replaceAll('-', '');
}

type CustomSort = {allowed: ProjectsScope; addJoin: SortJoin; joined?: boolean; matched?: QueryMatchedValues};

const sortGroups = ['number', 'date', 'timestamp', 'text', 'array', 'positions'] as const;
function sortGroup(field: Definition) {
  return isVersionCustomField(field.kind) ? 'positions'
    : field.kind === 'user' ? 'text' : customFieldStorage[field.kind].comparison;
}

export function sortBoundaryTypes(fields: Definition[]) {
  const groups = new Set(fields.map(sortGroup));
  const types = sortGroups.filter(type => groups.has(type));
  if (types.length > 1) return ['integer', ...types] as const;
  return groups.has('positions') ? ['text', 'positions'] as const : types;
}

export function sorting(fields: Definition[], sort?: CustomSort) {
  const groups = new Map<string, string[]>();
  for (const field of fields) {
    const type = sortGroup(field);
    const values = groups.get(type) ?? [];
    values.push(sort ? sortValue(field, sort) : projectedValue(field));
    groups.set(type, values);
  }
  const typed = sortGroups.flatMap((type) => {
    const values = groups.get(type);
    return values ? [values.length === 1 ? values[0]! : 'coalesce(' + values.join(',') + ')'] : [];
  });
  if (typed.length === 1) return groups.has('positions') ? ['p.key', typed[0]!] : [typed[0]!];
  // The first key orders the types and keeps truly empty values together. Each
  // remaining key is compared by PostgreSQL and passed through the same cursor.
  const typeKey = 'CASE ' + typed.map((value, i) => 'WHEN ' + value + ' IS NOT NULL THEN ' + i).join(' ') + ' END';
  return [typeKey, ...typed];
}

function versionSuggestionRows(field: Definition, allowed: ProjectsScope) {
  return versionSuggestions(allowed, `EXISTS (
    SELECT FROM issue_types t JOIN customfield_definitions d ON d.id=${sqlId(field.id)}
    WHERE t.project_id=v.project_id AND t.available AND customfield_visible(d,t.project_id,t.id)
  )`);
}

export function suggestionRows(field: Definition, allowed?: ProjectsScope, guestScope?: (personId: string) => string) {
  if (isVersionCustomField(field.kind)) return allowed ? versionSuggestionRows(field, allowed) : undefined;
  if (isSelection(field.kind)) {
    const id = sqlId(field.id);
    return `SELECT o->>'id' AS value,o->>'name' AS label
      FROM customfield_definitions d JOIN (
        SELECT field_id,project_ids,type_ids,options FROM customfield_contexts
        UNION ALL SELECT id,project_ids,type_ids,options FROM customfield_definitions
      ) c ON c.field_id=d.id CROSS JOIN LATERAL jsonb_array_elements(c.options) o
      WHERE d.id=${id} AND EXISTS (SELECT FROM visible i
        WHERE customfield_visible(d,i.project_id,i.type_id) AND customfield_context_matches(c.project_ids,c.type_ids,i.project_id,i.type_id))`;
  }
  const col = 'v.' + storage(field);
  const from = ' FROM visible i JOIN customfield_values v ON v.issue_id=i.id AND v.field_id=' + sqlId(field.id);
  const context = ' WHERE ' + inContext(field);
  if (isPerson(field.kind)) {
    const users = field.kind === 'user' ? ' JOIN users u ON u.id=' + col
      : ' CROSS JOIN LATERAL unnest(' + col + ') id(value) JOIN users u ON u.id::text=id.value';
    return 'SELECT u.id::text AS value,u.name AS label' + from + users + ' AND ' + selectablePerson('u') +
      context + (guestScope ? ' AND ' + guestScope('u.id') : '');
  }
  if (field.kind === 'group')
    return 'SELECT g.id::text AS value,g.name AS label' + from + ' JOIN permission_groups g ON g.id::text=' + col + context;
  if (field.kind === 'groups')
    return 'SELECT g.id::text AS value,g.name AS label' + from +
      ' CROSS JOIN LATERAL unnest(' + col + ') id(value) JOIN permission_groups g ON g.id::text=id.value' + context;
  if (field.kind === 'project')
    return allowed ? 'SELECT p.id::text AS value,p.name AS label' + from +
      ' JOIN projects p ON p.id::text=' + col + context + ' AND p.id IN (' + projectIds(allowed) + ')' : undefined;
  if (field.kind === 'labels')
    return 'SELECT label AS value,label' + from + ' CROSS JOIN LATERAL unnest(' + col + ') label' + context;
  if (fieldKind(field.kind) === 'string')
    return 'SELECT ' + col + ' AS value,' + col + ' AS label' + from + context +
      ' AND char_length(' + col + ')<=254';
  return undefined;
}
