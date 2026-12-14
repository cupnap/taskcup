import type {TestContext} from 'node:test';
import {Client, type QueryResult} from 'pg';
import {calendarFixtureMonth} from './dashboard-calendar-cases';

export type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Sort Method'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'WAL Records'?: number;
  'WAL FPI'?: number;
  'WAL Bytes'?: number;
  Plans?: PlanNode[];
};

export const planRelations = new Set(['issues', 'dashboard_calendar_updates', 'customfield_values', 'query_document_issue_rows']);

export function nodes(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

export const buffers = (node: PlanNode) => (node['Shared Hit Blocks'] ?? 0) + (node['Shared Read Blocks'] ?? 0);
export const scanned = (node: PlanNode) =>
  (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * node['Actual Loops'];

export function fullSortUnderLimit(node: PlanNode) {
  return node['Node Type'] === 'Limit' && node.Plans?.some(child =>
    child['Node Type'] === 'Sort' && child['Sort Method'] !== 'top-N heapsort'
      && child.Plans?.some(input => input['Actual Rows'] > 1_000));
}

export function capture(t: TestContext) {
  const traces: {plan: PlanNode; uuidArray: number}[] = [];
  let active = false;
  const query = Client.prototype.query;
  const run = (client: Client, text: string, values: unknown) =>
    (query as (text: string, values: unknown) => Promise<QueryResult<{ 'QUERY PLAN': {Plan: PlanNode}[] }>>).call(client, text, values);
  async function explained(this: Client, ...args: unknown[]) {
    // Pin the SQL calendar clock for the same three-month fixture on each run.
    if (active && typeof args[0] === 'string' && args[0].includes("date_trunc('month',current_date)")
        && args[0].includes('generate_series(-1,1) offset_number')) {
      args[0] = args[0].replace('current_date', "date '" + calendarFixtureMonth + "'");
    }
    const [sql, values] = args;
    // EXPLAIN executes an extra copy in the request's snapshot. Give the
    // probe time to finish even while replaying an unbounded baseline plan.
    if (active && typeof sql === 'string' && /^BEGIN\b/i.test(sql)) {
      await run(this, "SET statement_timeout='60s'; SET transaction_timeout='60s'", undefined);
    }
    if (active && typeof sql === 'string' && /^\s*(SELECT|WITH)\b/i.test(sql)) {
      const plan = (await run(this, 'EXPLAIN (FORMAT JSON) ' + sql, values)).rows[0]!['QUERY PLAN'][0]!.Plan;
      if (nodes(plan).some(node => planRelations.has(node['Relation Name'] ?? ''))) {
        const measured = await run(this, 'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON) ' + sql, values);
        const executed = measured.rows[0]!['QUERY PLAN'][0]!.Plan;
        if (nodes(executed).some(node => planRelations.has(node['Relation Name'] ?? '') && node['Actual Loops'] > 0))
          traces.push({plan: executed, uuidArray: Math.max(0, ...(Array.isArray(values) ? values : []).map(value =>
            Array.isArray(value) && typeof value[0] === 'string' && /^[a-f\d-]{36}$/i.test(value[0]) ? value.length : 0))});
      }
    }
    return (query as (...input: unknown[]) => unknown).apply(this, args);
  }
  Client.prototype.query = explained as typeof query;
  t.after(() => {
    Client.prototype.query = query;
  });
  return async <T>(read: () => Promise<T>) => {
    traces.length = 0;
    active = true;
    try {
      return {data: await read(), plans: [...traces]};
    } finally {
      active = false;
    }
  };
}
