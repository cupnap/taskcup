import assert from 'node:assert/strict';
import {Client, type Pool} from 'pg';

type Statement = {text: string; values: unknown[]; client: Client; plan?: PlanNode};
type PlanResult = {rows: {'QUERY PLAN': [{Plan: PlanNode}]}[]};
const explain = 'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ';

export type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Rows Removed by Index Recheck'?: number;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
};

export async function captureApprovalPlanQueries<T>(work: () => Promise<T>, inspect?: (text: string) => boolean) {
  const queries: Statement[] = [];
  const original = Client.prototype.query;
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const [config, values] = args as [string | {text?: string; values?: unknown[]}, unknown[] | undefined];
    const text = typeof config === 'string' ? config : config?.text;
    const run = original as (...rest: unknown[]) => unknown;
    if (!text) return run.apply(this,args);
    const statement: Statement = {text, values: values ?? (typeof config === 'string' ? [] : config.values ?? []), client: this};
    queries.push(statement);
    if (!inspect?.(text)) return run.apply(this,args);
    // Inspect the read inside the batch, before the worker can refresh statistics.
    return (run.call(this, explain + text, statement.values) as Promise<PlanResult>).then(({rows}) => {
      statement.plan = rows[0]!['QUERY PLAN'][0].Plan;
      return run.apply(this,args);
    });
  } as typeof original;
  try {
    return {result: await work(), queries};
  } finally {
    Client.prototype.query = original;
  }
}

export async function explainPlan(pool: Pool, queries: Statement[], query: Statement) {
  const client = await pool.connect();
  try {
    // The test may have just processed a batch. Replaying a write or lock
    // must not change the fixture or acquire locks beyond this transaction.
    await client.query("SET transaction_timeout='120s'");
    await client.query('BEGIN');
    try {
      await client.query("SET LOCAL statement_timeout='100s'");
      for (const prior of queries.slice(0, queries.indexOf(query))) {
        if (/^\s*(SET LOCAL|SELECT set_config)/i.test(prior.text) && !/timeout/i.test(prior.text))
          await client.query(prior.text, prior.values);
      }
      const {rows: [result]} = await client.query<{'QUERY PLAN': [{Plan: PlanNode}]}>(
        explain + query.text, query.values);
      return result!['QUERY PLAN'][0].Plan;
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.query('RESET transaction_timeout');
    client.release();
  }
}

export function planNodes(root: PlanNode): PlanNode[] {
  return [root, ...(root.Plans ?? []).flatMap(planNodes)];
}

export function planBuffers(root: PlanNode) {
  return (root['Shared Hit Blocks'] ?? 0) + (root['Shared Read Blocks'] ?? 0);
}

export function assertNoLargeSeqScan(root: PlanNode, tables: string[]) {
  const scanned = planNodes(root).filter(node => node['Node Type'] === 'Seq Scan' &&
    node['Actual Loops'] > 0 && tables.includes(node['Relation Name'] ?? ''));
  assert.deepEqual(scanned.map(node => node['Relation Name']), [], 'sequential scans of large relations');
}
