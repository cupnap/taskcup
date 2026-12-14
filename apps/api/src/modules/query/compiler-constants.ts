import {constantNameMatches} from '../../core/issue-constant-text';
import {queryCreatorSql} from './creator';
import {categories, projectIdForKey} from './compiler-scope';
import type {Operand,Token} from './parser';

export const referenceFields = new Map([
  ['type', { table: 'issue_types', id: 'i.type_id', column: 'name' }],
  ['status', { table: 'issue_statuses', id: 'i.status_id', column: 'name' }],
  ['statusCategory', { table: 'issue_statuses', id: 'i.status_id', column: 'category' }],
  ['priority', { table: 'issue_priorities', id: 'i.priority_id', column: 'name' }],
  ['assignee', { table: 'users', id: 'i.assignee_id', column: 'name', nullable: true }],
  ['reporter', { table: 'users', id: 'i.author_id', column: 'name' }],
  ['creator', { table: 'users', get id() { return queryCreatorSql(); }, column: 'name' }],
]);
export function referenceIds(name: string, value: string, operator: string) {
  const reference = referenceFields.get(name)!;
  const condition = name === 'status' || name === 'priority'
    ? constantNameMatches(name, 'o', value)
    : 'o.' + reference.column + ' ' + operator + ' ' + value;
  return 'SELECT o.id FROM ' + reference.table + ' o WHERE ' + condition;
}

function wantedNames(kind: string, labels: string) {
  // Read the stock aliases for the input labels once, before visiting any
  // project reference rows. Custom translations still belong to each row.
  return `WITH wanted AS MATERIALIZED (
    SELECT label, lower(label) AS name, ARRAY(
      SELECT stock.canonical_name FROM localization_stock_constants stock
      WHERE stock.kind='${kind}' AND EXISTS (
        SELECT FROM jsonb_each(stock.translations) localized(locale,entry)
        WHERE lower(entry->>'name')=lower(label)
      )
    ) AS stock_names
    FROM unnest(${labels}) labels(label)
  ) `;
}

function matchesWanted(alias: string, translations = alias) {
  return `(lower(${alias}.name)=wanted.name OR ${alias}.name=ANY(wanted.stock_names)
    OR EXISTS (SELECT FROM jsonb_each(${translations}.translations) localized(locale,entry)
      WHERE lower(entry->>'name')=wanted.name))`;
}

type CatalogueLookup = {field: 'type' | 'priority'; labels: string[]; project?: string; ids: string[]};
export type CatalogueLookups = Map<string, CatalogueLookup>;

function matchingTypes(match: string, projects: string) {
  return `SELECT o.catalogue_id FROM issue_types o JOIN issue_type_catalogue tc ON tc.id=o.catalogue_id
    WHERE ${match} AND ${projects} ORDER BY o.catalogue_id LIMIT 1`;
}

function selectedTypes(labels: string, projects: string) {
  return wantedNames('type', labels) + 'SELECT matched.catalogue_id FROM wanted CROSS JOIN LATERAL (' +
    matchingTypes(matchesWanted('o', 'tc'), projects) + ') matched';
}

export function resolveCatalogueLookup(lookup: CatalogueLookup, bind: (value: unknown) => string, allowed: () => string) {
  const labels = bind(lookup.labels) + '::text[]';
  const visible = lookup.project === undefined ? allowed() : undefined;
  if (lookup.field === 'type') {
    const project = lookup.project === undefined ? ''
      : 'AND o.project_id=' + projectIdForKey(bind(lookup.project) + '::text');
    // Test visibility once per matching catalogue entry, stopping at the first
    // readable project. The UUID tie-break remains independent of locale.
    const eligible = visible ? `WHERE EXISTS (${visible} WHERE id=ANY(candidate.projects))` : '';
    return wantedNames('type', labels) + `SELECT wanted.label, ARRAY(
      SELECT candidate.catalogue_id FROM (
        SELECT o.catalogue_id, array_agg(o.project_id) AS projects FROM issue_types o
        JOIN issue_type_catalogue tc ON tc.id=o.catalogue_id
        WHERE ${matchesWanted('o', 'tc')} ${project} GROUP BY o.catalogue_id
      ) candidate ${eligible} ORDER BY candidate.catalogue_id LIMIT 1
    ) AS ids, true AS enabled FROM wanted`;
  }
  return wantedNames('priority', labels) + `SELECT wanted.label, matched.ids, EXISTS (
    SELECT FROM project_issue_priorities p WHERE p.id=ANY(matched.ids) AND p.project_id IN (${visible})
  ) AS enabled FROM wanted CROSS JOIN LATERAL (
    SELECT ARRAY(SELECT o.id FROM issue_priorities o WHERE ${matchesWanted('o')}) AS ids
  ) matched`;
}

export function issueConstantIds(anchoredId: string | undefined, visibleProjects: () => string,
  anchor?: string, lookups?: CatalogueLookups,
) {
  function constantProjects(column: string, project = anchoredId) {
    return project ? column + '=' + project : column + ' IN (' + visibleProjects() + ')';
  }
  function typeIds(value: string, explicitId: boolean, project = anchoredId) {
    if (explicitId) return `SELECT id FROM issue_types WHERE id=${value}::uuid OR catalogue_id=${value}::uuid`;
    // Both current and historical predicates pick the same visible catalogue entry.
    return 'SELECT t.id FROM issue_types t WHERE t.catalogue_id=(' +
      matchingTypes(constantNameMatches('type', 'o', value, 'tc'), constantProjects('o.project_id', project)) + ')';
  }
  function orderedConstantIds(name: string, table: string, operator: string, value: string, explicitId: boolean,
    project = anchoredId) {
    const compare = '(o.position,o.id) ' + operator + ' (boundary.position,boundary.id)';
    if (name === 'priority') {
      const match = explicitId ? 'r.id=' + value + '::uuid' : constantNameMatches('priority', 'r', value);
      return `SELECT o.id FROM issue_priorities o CROSS JOIN (
        SELECT r.position,r.id FROM issue_priorities r WHERE ${match}
          AND EXISTS (SELECT FROM project_issue_priorities enabled
            WHERE enabled.id=r.id AND ${constantProjects('enabled.project_id', project)})
        ORDER BY r.id LIMIT 1
      ) boundary WHERE ${compare}`;
    }
    const status = explicitId ? 'b.id=' + value + '::uuid' : constantNameMatches('status', 'b', value);
    const match = name === 'type' ? 'b.id IN (' + typeIds(value, explicitId, project) + ')' : status;
    return `SELECT o.id FROM ${table} o JOIN (
      SELECT DISTINCT ON (b.project_id) b.project_id,b.position,b.id FROM ${table} b
      WHERE ${match} ORDER BY b.project_id,b.id
    ) boundary USING(project_id) WHERE ${compare}`;
  }
  function catalogueIds(name: string, operands: Operand[], bind: (value: unknown) => string, negative: boolean,
    checkLiteral: (token: Token, literal: string) => void,
  ) {
    const literals = operands.map(({token}) => {
      const literal = name === 'statusCategory' ? categories.get(token.text.toLowerCase()) ?? token.text : token.text;
      checkLiteral(token, literal);
      return literal;
    });
    const reference = referenceFields.get(name)!;
    if (lookups && (name === 'type' || name === 'priority')) {
      const project = name === 'type' ? anchor : undefined;
      const key = JSON.stringify([name, project, literals]);
      let lookup = lookups.get(key);
      if (!lookup) {
        lookup = {field: name, labels: literals, project, ids: []};
        lookups.set(key, lookup);
      }
      const ids = bind(lookup.ids) + '::uuid[]';
      if (name === 'priority' && !negative) return 'SELECT unnest(' + ids + ') AS id';
      const column = name === 'type' ? 'catalogue_id' : 'id';
      return 'SELECT id FROM ' + reference.table + ' WHERE ' + column +
        (negative ? '<>ALL(' : '=ANY(') + ids + ')';
    }
    const param = bind(literals) + '::text[]';
    if (name === 'statusCategory')
      return 'SELECT id FROM ' + reference.table + ' WHERE category' + (negative ? '<>ALL(' : '=ANY(') + param + ')';
    if (name === 'type') {
      const catalogues = selectedTypes(param, constantProjects('o.project_id'));
      return 'SELECT id FROM issue_types WHERE catalogue_id' +
        (negative ? '<>ALL' : '=ANY') + '(ARRAY(' + catalogues + '))';
    }
    return wantedNames(name, param) + 'SELECT o.id FROM ' + reference.table + ' o WHERE ' +
      (negative ? 'NOT ' : '') + 'EXISTS (SELECT FROM wanted WHERE ' + matchesWanted('o') + ')';
  }
  return {typeIds, orderedConstantIds, catalogueIds};
}
