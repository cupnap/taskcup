import type {Pool} from 'pg';
import {nodes, sharedBlocks, type PlanNode} from './query-plan-inspection';

// Allow for the project index, interleaved edited tuples and page hydration.
const pageReadOverhead = 2_500;

export async function issueHeapBlocks(pool: Pool) {
  const {rows:[size]} = await pool.query<{blocks:number}>(
    "SELECT (pg_relation_size('issues')/current_setting('block_size')::int)::int AS blocks");
  return size!.blocks;
}

export function updatedPageReadBudget(heapBlocks: number, scopedFraction = 1) {
  return Math.ceil(heapBlocks * scopedFraction) + pageReadOverhead;
}

export function updatedPageReadProblem(label: string, plans: readonly PlanNode[], budget: number) {
  const buffers = plans.reduce((sum, plan) => sum + sharedBlocks(plan), 0);
  return buffers > budget ? `${label}: reads ${buffers} buffers (budget ${budget})` : undefined;
}

export const actualRows = (node: PlanNode) => (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 0);

export function updatedPageShapeProblems(label: string, plans: readonly PlanNode[], pageSize: number) {
  const problems: string[] = [];
  const all = plans.flatMap(plan => [...nodes(plan)]);
  const heapScans = all.filter(node => node['Relation Name'] === 'issues' && actualRows(node) > pageSize * 2);
  if (heapScans.length > 1) problems.push(label + ': scans matching issues more than once');
  for (const node of all) {
    if (node['Node Type'] === 'Sort' && node.Plans?.some(child => actualRows(child) > pageSize * 2) &&
        node['Sort Method'] !== 'top-N heapsort')
      problems.push(label + ': performs a full sort of matching rows');
  }
  return problems;
}
