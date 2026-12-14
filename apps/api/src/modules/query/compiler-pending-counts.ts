import type {Field} from './fields';
import {requiresOrderedValue, type QueryCompilationScope} from './compiler-scope';
import type {Expression, Token} from './parser';

const keyedJoinLimit = 4096;
const creationOperators = new Set(['=', 'IN', '<', '<=', '>', '>=']);
const literalFields = new Set(['project', 'status', 'type', 'priority', 'assignee']);

export function pendingCountJoins(exactKeys: boolean, preferKeyed: boolean) {
  let keyed = false;
  let set = false;
  let byCreation = false;
  const restrictions: string[] = [];
  return {
    get keyed() { return keyed; },
    get set() { return set; },
    join(field: Field) {
      if (!field.keyedJoin) return;
      if (exactKeys || preferKeyed) {
        keyed = true;
        return field.keyedJoin;
      }
      set = true;
    },
    restrict(node: Extract<Expression, {kind: 'predicate'}>, field: Field | undefined, sql: string, required: boolean) {
      if (!required || !field || !('name' in field) || typeof field.name !== 'string' || field.quoted) return;
      const literal = !node.values.some(({args}) => args);
      if (field.name === 'created' && creationOperators.has(node.operator)) {
        byCreation = true;
        restrictions.push(sql);
      } else if (literal && (node.operator === '=' || node.operator === 'IN') && literalFields.has(field.name)) {
        restrictions.push(sql);
      }
    },
    probe(scopedRows: (sql: string) => string, scope: QueryCompilationScope, values: readonly unknown[], project?: string) {
      if (!set) return;
      const visible = project && scope.forProject ? scope.forProject(project) : scope.sql;
      const order = project ? ' ORDER BY ' + (byCreation ? 'i.created_at DESC NULLS LAST' : 'i.number DESC') + ',i.id DESC' : '';
      const filter = [...restrictions, ...(project ? ['i.project_id=' + project] : [])];
      const where = filter.length ? ' WHERE ' + filter.join(' AND ') : '';
      const sql = scopedRows(visible) + 'SELECT count(*)<=' + keyedJoinLimit + ' AS use_keyed_join FROM (' +
        'SELECT 1 FROM visible i LEFT JOIN projects p ON p.id=i.project_id' + where + order +
        ' LIMIT ' + (keyedJoinLimit + 1) + ') candidates';
      const probeValues: unknown[] = [];
      const parameters = new Map<string, number>();
      return {sql: sql.replace(/\$(\d+)/g, (_, index: string) => {
        if (!parameters.has(index)) parameters.set(index, probeValues.push(values[Number(index) - 1]));
        return '$' + parameters.get(index);
      }), values: probeValues, ordered: Boolean(project)};
    },
  };
}

function canOrderLinkCounts(node: Expression | undefined, field: Field, definition: (token: Token) => Field | undefined): boolean {
  if (!node) return true;
  if (node.kind === 'not') return canOrderLinkCounts(node.child, field, definition);
  if (node.kind !== 'predicate') return node.children.every(child => canOrderLinkCounts(child, field, definition));
  const used = definition(node.field);
  return used === field || (used && 'name' in used && used.name === 'project' && !used.quoted) === true;
}

export function indexedScalarPage(where: Expression | undefined, field: Field | undefined, definition: (token: Token) => Field | undefined,
  options: {available: boolean; indexScope?: string; unjoined: boolean; matches: string; withScope: (sql: string) => string}) {
  if (!options.available || !options.indexScope || !field) return;
  const fullIndex = field.projectIndexOrder && options.unjoined && canOrderLinkCounts(where, field, definition);
  const partialIndex = field.indexedNonNullOrder && where && requiresOrderedValue(where, field, definition);
  if (!fullIndex && !partialIndex) return;
  const matches = options.matches + ' AND ' + field.expression + ' IS NOT NULL';
  return {with: options.withScope(options.indexScope), sql: 'SELECT i.id,' + field.expression + ' AS sort0' + matches,
    matches, countWithBitmap: Boolean(fullIndex)};
}
