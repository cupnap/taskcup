import type {TestContext} from 'node:test';
import {Client, type Pool} from 'pg';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {issuesPerSortPartition} from '../src/modules/query/compiler-pages';
import {queryWorkMem} from '../src/modules/query/execution';

export type Statement = {sql: string; values: unknown[]};
export type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  Alias?: string;
  'Parent Relationship'?: string;
  'Subplan Name'?: string;
  'CTE Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Filter?: string;
  'Recheck Cond'?: string;
  'Plan Rows'?: number;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Sort Key'?: string[];
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'WAL Records'?: number;
  'Exact Heap Blocks'?: number;
  'Lossy Heap Blocks'?: number;
  'Temp Read Blocks'?: number;
  'Temp Written Blocks'?: number;
  'Sort Method'?: string;
  Plans?: PlanNode[];
};

export function* nodes(plan: PlanNode, skipSubplans = false): Generator<PlanNode> {
  if (skipSubplans && (plan['Parent Relationship'] === 'SubPlan' || plan['Parent Relationship'] === 'InitPlan')) return;
  yield plan;
  for (const child of plan.Plans ?? []) yield* nodes(child, skipSubplans);
}

export function sharedBlocks(plan: PlanNode) {
  return (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);
}

export function unboundedPageSorts(plan: PlanNode, lastIssueNumber: number, pageSize: number) {
  const maximumMergedRows = (Math.floor(lastIssueNumber / issuesPerSortPartition) + 1) * (pageSize + 1);
  return [...nodes(plan)].filter(node => node['Sort Key'] && node['Actual Loops'] &&
    node.Plans?.some(input => {
      const merging = input['Node Type'] === 'CTE Scan' && input['CTE Name'] === 'query_partition_pages';
      return (input['Actual Rows'] ?? 0) > (merging ? maximumMergedRows : issuesPerSortPartition);
    }));
}

export const isPageStatement = (sql: string) => sql.includes('__taskcup_cursor');
export const isCountStatement = (sql: string) => /SELECT count\(\*\)::int AS count\b/.test(sql);
export const isSearchStatement = (sql: string) => isPageStatement(sql) || isCountStatement(sql);
const tqlSessionSetup = (sql: string) => sql.startsWith('SELECT pg_backend_pid() AS pid,set_config(');

export function captureStatements(t: TestContext,includeStatement?:(sql:string)=>boolean) {
  const query = Client.prototype.query;
  const searchConnections = new WeakMap<Client, {setup: Statement; actorId?: string}>();
  const byActor = new Map<string, Statement[]>();
  let recording: {statements: Statement[]; plansOnly: boolean} | undefined;
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const [sql, values] = args;
    if (typeof sql === 'string') {
      const statement: Statement = {sql, values: Array.isArray(values) ? values : []};
      if (tqlSessionSetup(sql)) searchConnections.set(this, {setup: statement});
      const connection = searchConnections.get(this);
      if (!connection && includeStatement?.(sql)) recording?.statements.push(statement);
      if (connection) {
        recording?.statements.push(statement);
        // HTTP runs in a separate async context. Match concurrent real requests
        // to the actor whose TQL transaction acquired the pooled connection.
        const admission = sql.includes(' AS admitted') && /FROM users(?: u)? WHERE (?:u\.)?id=\$1::uuid/.test(sql);
        if (admission && typeof statement.values[0] === 'string') {
          connection.actorId = statement.values[0];
          byActor.get(connection.actorId)?.push(connection.setup);
        }
        if (connection.actorId) byActor.get(connection.actorId)?.push(statement);
      }
      // The registry executes each captured data statement with EXPLAIN
      // ANALYZE. Skip the duplicate execution inside the endpoint.
      if (connection && recording?.plansOnly && isSearchStatement(sql))
        return Promise.resolve({rows: isPageStatement(sql) ? [] : [{count: 0}]});
    }
    return (query as (...rest: unknown[]) => unknown).apply(this, args);
  } as typeof query;
  t.after(() => { Client.prototype.query = query; });
  return async <T>(run: () => Promise<T>, plansOnly = false, actorId?: string) => {
    const statements: Statement[] = [];
    if (actorId) byActor.set(actorId, statements);
    else recording = {statements, plansOnly};
    try {
      return {result: await run(), statements};
    } finally {
      if (actorId) byActor.delete(actorId);
      else recording = undefined;
    }
  };
}

export async function explain(pool: Pool, statements: Statement[], analyze: boolean,
  includeRead: (sql: string) => boolean = () => true,
) {
  // This transaction measures plan shape and buffers. The captured HTTP request keeps its own deadline.
  return maintenanceTransaction(pool, async client => {
    const plans: {statement: Statement; plan: PlanNode}[] = [];
    await client.query('SET TRANSACTION READ ONLY');
    if (statements.some(({sql}) => tqlSessionSetup(sql)))
      await client.query("SELECT set_config('work_mem',$1,true),set_config('jit','off',true)", [queryWorkMem]);
    if (analyze) await client.query("SET LOCAL statement_timeout='30s'");
    for (const statement of statements) {
      if (statement.sql.includes("set_config('TimeZone'") && statement.values.length === 1) {
        await client.query(`SELECT set_config('TimeZone',coalesce(time_zone,admin_site_setting_text('timeZone')),true)
          FROM users WHERE id=$1::uuid`, statement.values);
      } else if (/^(SET LOCAL (?:enable_|work_mem)|RESET enable_)/i.test(statement.sql)) {
        await client.query(statement.sql, statement.values);
      } else if (includeRead(statement.sql) && /^\s*(SELECT|WITH)\b/i.test(statement.sql) &&
          /\b(issues|query_document_issue_rows|query_documents|query_issue_substrings|worklog_entries|board_sprint_history|release_issue_versions|customfield_values|issue_comments)\b/.test(statement.sql)) {
        const {rows: [result]} = await client.query<{'QUERY PLAN': [{Plan: PlanNode}]}>(
          'EXPLAIN (FORMAT JSON' + (analyze ? ', ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF' : '') + ') ' + statement.sql, statement.values,
        );
        plans.push({statement, plan: result!['QUERY PLAN'][0].Plan});
      }
    }
    return plans;
  });
}
