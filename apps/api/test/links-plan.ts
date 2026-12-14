import assert from 'node:assert/strict';
import type {Pool} from 'pg';
import {type captureStatements, explain, type PlanNode} from './query-plan-inspection';

export type SearchPlan = {pages: PlanNode[]; counts: PlanNode[]; candidateProbes: PlanNode[][]};

export async function planOf(pool: Pool, capture: ReturnType<typeof captureStatements>,
  request: (endpoint: 'search' | 'count') => Promise<Response>, execute = false): Promise<SearchPlan> {
  const plan: SearchPlan = {pages: [], counts: [], candidateProbes: [[], []]};
  const linkCountSql = /\b(external_link_count|linked_page_count|linked_design_count|links_pending_counts)\b/;
  const isPage = (sql: string) => sql.includes(' AS __taskcup_cursor') && linkCountSql.test(sql);
  const isCount = (sql: string) => sql.startsWith('WITH visible AS ') && sql.includes('SELECT count(*)::int AS count');
  const isProbe = (sql: string) => execute && sql.includes(' AS use_keyed_join FROM (');
  for (const [index, endpoint] of (['search', 'count'] as const).entries()) {
    const {result, statements} = await capture(() => request(endpoint), true);
    assert.equal(result.status, 200, await result.text());
    // Replay the captured SQL with its planner settings outside the request deadline.
    const plans = await explain(pool, statements, execute, sql => isPage(sql) || isCount(sql) || isProbe(sql));
    for (const {statement, plan: root} of plans) {
      if (isProbe(statement.sql)) plan.candidateProbes[index]!.push(root);
      else (isPage(statement.sql) ? plan.pages : plan.counts).push(root);
    }
  }
  assert.equal(plan.pages.length, 1, 'one statement reads the TQL page');
  assert.equal(plan.counts.length, 1, 'one statement counts the TQL matches');
  return plan;
}

const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
export function pendingWork(plan: SearchPlan) {
  const blocks = (node: PlanNode) => (node['Shared Hit Blocks'] ?? 0) + (node['Shared Read Blocks'] ?? 0);
  return [...plan.pages, ...plan.counts].map((root, index) => {
    const reads = nodes(root).filter(node => node['Relation Name'] === 'links_pending_counts');
    return {
      probes: reads.reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0),
      pendingBlocks: reads.reduce((sum, node) => sum + blocks(node), 0),
      totalBlocks: blocks(root),
      candidateBlocks: plan.candidateProbes[index]!.reduce((sum, probe) => sum + blocks(probe), 0),
      reads: reads.map(node => node['Node Type']),
    };
  });
}
const rowsIn = (node: PlanNode) => node['Actual Rows'] ?? node['Plan Rows'] ?? 0;
const sortBelowLimit = (node: PlanNode, below = false): boolean =>
  (below && ['Sort', 'Incremental Sort'].includes(node['Node Type'])) ||
  (node.Plans ?? []).some(child => !['InitPlan', 'SubPlan'].includes(child['Parent Relationship'] ?? '')
    && sortBelowLimit(child, below || node['Node Type'] === 'Limit'));

// The shape a search must keep. Every statement: no read of the given tables, index probes for `keyed` tables, and,
// when `selective`, no Seq Scan of issues and the named index. Page statements of a search that does not visit a
// whole project also must not sort more than a page worth of candidates.
export function planProblems(plan: SearchPlan, {
  index, orderedIndex, untouched = [], keyed = [], selective = false, sortedRows = 1000, wholeProject = true, maxProbes,
}: {
  index?: string; orderedIndex?: string; untouched?: readonly string[]; keyed?: readonly string[]; selective?: boolean;
  sortedRows?: number; wholeProject?: boolean; maxProbes?: number;
}) {
  const problems: string[] = [];
  const statements = [...plan.pages, ...plan.counts].map(nodes);
  for (const all of statements) {
    if (selective && all.some(node => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'issues')) problems.push('Seq Scan on issues');
    for (const table of untouched) if (all.some(node => node['Relation Name'] === table)) problems.push('reads ' + table);
    for (const table of keyed) {
      const reads = all.filter(node => node['Relation Name'] === table);
      for (const read of reads) {
        const conditions = nodes(read).map(node => node['Index Cond'] ?? '');
        if (!conditions.some(condition => /\bissue_id\s*=\s*\w+\.id\b/.test(condition)))
          problems.push(read['Node Type'] + ' on ' + table + ' without an issue key');
      }
      const loops = reads.reduce((total, read) => total + (read['Actual Loops'] ?? 0), 0);
      if (maxProbes !== undefined && loops > maxProbes) problems.push(loops + ' probes of ' + table);
    }
  }
  if (index && !statements.some(all => all.some(node => node['Index Name'] === index))) problems.push('index ' + index + ' unused');
  if (orderedIndex) for (const page of plan.pages) {
    if (sortBelowLimit(page)) problems.push('sorts the entire match set before LIMIT');
    if (!nodes(page).some(node => node['Index Name'] === orderedIndex && ['Index Scan', 'Index Only Scan'].includes(node['Node Type'])))
      problems.push('does not read the page in order from ' + orderedIndex);
  }
  for (const page of wholeProject ? [] : plan.pages) {
    for (const sort of nodes(page).filter(node => node['Node Type'] === 'Sort')) {
      const input = (sort.Plans ?? []).reduce((sum, child) => sum + rowsIn(child), 0);
      if (input > sortedRows) problems.push('Sort of ' + input + ' rows under LIMIT');
    }
  }
  return problems;
}
