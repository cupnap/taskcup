import {idSchema, type Actor, type BoardFilters} from '@taskcup/shared';
import {bindQueryScope, queryFieldAt, staticQueryFields, type QueryFieldCatalog, type QueryScope} from './fields';
import type {Expression} from './parser';
import {boardCountSlices, type CountAxes, type CountGrant} from './board-count-slices';
import type {AccessService} from '../../core';
import type {IssueConnection} from '../issues';

export type BoardCountToolbar = Pick<BoardFilters, 'mine' | 'assigneeId' | 'label'>;
export type BoardCountSummary = {sql:string; projectIds:string[]};
type Bind = (value: unknown) => string;
// Three referenced labels read their triple intersection from the issues.
const maxLabels = 3;

const dimensions = new Set(['project', 'status', 'statuscategory', 'type', 'priority']);
const equality = new Set(['=', '!=', 'IN', 'NOT IN']);

export function boardCountAxes(expressions: readonly (Expression | undefined)[], catalog: QueryFieldCatalog,
  filters: BoardCountToolbar, actorId: string, currentUserId: string,
): CountAxes | undefined {
  const labels = new Set(filters.label === undefined ? [] : [filters.label]);
  const assignees = new Set<string | null>();
  if (filters.mine) assignees.add(actorId.toLowerCase());
  if (filters.assigneeId) assignees.add(filters.assigneeId === 'unassigned' ? null : filters.assigneeId.toLowerCase());
  function supported(node: Expression): boolean {
    if (node.kind === 'not') return supported(node.child);
    if (node.kind !== 'predicate') return node.children.every(supported);
    const field = queryFieldAt(catalog, node.field.text, node.field.kind === 'string');
    if (!field) return false;
    const name = field.name.toLowerCase();
    if (field !== staticQueryFields().get(name) || node.operator === 'WAS' || node.operator === 'CHANGED') return false;
    if (dimensions.has(name)) return node.values.every(({args}) => !args);
    if (name === 'labels' && equality.has(node.operator)) {
      for (const {token, args} of node.values) {
        if (args || (token.kind === 'word' && token.text.toLowerCase() === 'empty')) return false;
        labels.add(token.text);
      }
      return true;
    }
    if (name === 'assignee') {
      assignees.add(null);
      if (node.operator === 'IS EMPTY' || node.operator === 'IS NOT EMPTY') return true;
      if (!equality.has(node.operator)) return false;
      for (const {token, args} of node.values) {
        if (args && !args.length && token.text.toLowerCase() === 'currentuser') assignees.add(currentUserId.toLowerCase());
        else if (!args && idSchema.safeParse(token.text).success) assignees.add(token.text.toLowerCase());
        else return false;
      }
      return true;
    }
    return false;
  }
  // A toolbar assignee is an equality: unassigned issues match it as little
  // as the other assignees. TQL predicates add their own NULL partition.
  if (!expressions.every(node => !node || supported(node)) || labels.size > maxLabels) return;
  return {labels: [...labels], assignees: [...assignees]};
}

// The counters are an unlogged projection: a crash or a failover empties it
// together with its readiness row, and the overview reads the issues until
// the backfill has rebuilt it.
export async function boardCountRows(access: AccessService, client: IssueConnection, actor: Actor, projectScope: QueryScope,
  axes: CountAxes, bind: Bind,
): Promise<BoardCountSummary|undefined> {
  const values: unknown[] = [];
  const param = (value: unknown) => '$' + values.push(value);
  if (access.issueSnapshotVisibility(actor, () => 'NULL') === 'FALSE') return;
  const grants = access.issueReadGrantScope(actor, 'issue.view');
  const {rows} = await client.query<CountGrant & {ready: boolean}>(
    `SELECT r.ready,g.* FROM (SELECT EXISTS (SELECT FROM board_issue_count_ready WHERE complete) AS ready) r
     LEFT JOIN ((${bindQueryScope(grants, param)}) g JOIN (${bindQueryScope(projectScope, param)}) p USING(id))
       ON g.general OR g.author OR g.assignee`,
    values,
  );
  if (!rows[0]?.ready) return;
  const granted = rows.filter(row => row.id);
  // Personal grants partition only by the viewer as the assignee.
  const viewer = actor.id.toLowerCase();
  if (granted.some(row => !row.general) && axes.assignees.some(id => id !== viewer)) return;
  return {
    sql: `SELECT i.* FROM (${boardCountSlices(granted, actor.id, axes, bind)}) i
      WHERE ${access.issueSnapshotVisibility(actor, bind)}`,
    projectIds: granted.map(({id}) => id),
  };
}
