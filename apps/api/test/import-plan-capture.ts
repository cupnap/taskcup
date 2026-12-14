import assert from 'node:assert/strict';
import {Client,type Pool} from 'pg';

export type Statement = {text:string;values:unknown[];scope?:unknown};
type Plan = {'Node Type':string;'Relation Name'?:string;'Index Name'?:string;'Plan Rows'?:number;
  'Actual Rows'?:number;'Actual Loops'?:number;'Rows Removed by Filter'?:number;'Rows Removed by Index Recheck'?:number;
  'Shared Hit Blocks'?:number;'Shared Read Blocks'?:number;Plans?:Plan[]};

let captured:Statement[]|undefined;
let statementScope:(()=>unknown)|undefined;
const query = Client.prototype.query as (...args:unknown[]) => unknown;
(Client.prototype as unknown as {query:unknown}).query = function (this:Client,config:unknown,values?:unknown,callback?:unknown) {
  if (captured) {
    const text = typeof config === 'string' ? config : (config as {text?:string}|undefined)?.text;
    const params = Array.isArray(values) ? values : (config as {values?:unknown[]}|undefined)?.values ?? [];
    if (text) captured.push({text,values:params,scope:statementScope?.()});
  }
  return query.call(this,config,values,callback);
};

// Every statement any connection of this process sends while the work runs; the work may watch them as they arrive.
export async function captureStatements<T>(work:(statements:readonly Statement[])=>Promise<T>,scope?:()=>unknown) {
  const own:Statement[] = [];
  captured = own;
  statementScope = scope;
  try { return {value:await work(own),statements:own}; }
  finally {
    if (captured === own) {
      captured = undefined;
      statementScope = undefined;
    }
  }
}

function nodes(plan:Plan):Plan[] {
  return [plan,...(plan.Plans ?? []).flatMap(nodes)];
}

export async function planNodes(pool:Pool,{text,values}:Statement) {
  const {rows:[row]} = await pool.query<{'QUERY PLAN':[{Plan:Plan}]}>(
    'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON) '+text,values);
  return nodes(row!['QUERY PLAN'][0].Plan);
}

export async function sourcePlanWork(pool:Pool,{text,values}:Statement) {
  const {rows:[row]} = await pool.query<{'QUERY PLAN':[{Plan:Plan}]}>(
    'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON) '+text,values);
  const plan = row!['QUERY PLAN'][0].Plan;
  const scans = nodes(plan).filter(node => node['Relation Name']==='import_issue_sources');
  return {
    blocks:(plan['Shared Hit Blocks'] ?? 0)+(plan['Shared Read Blocks'] ?? 0),
    rows:scans.reduce((sum,node) => sum+(node['Actual Loops'] ?? 0)*(
      (node['Actual Rows'] ?? 0)+(node['Rows Removed by Filter'] ?? 0)+(node['Rows Removed by Index Recheck'] ?? 0)),0),
    indexes:nodes(plan).flatMap(node => node['Index Name'] ? [node['Index Name']] : []),
  };
}

// Explains each distinct statement in a rolled back transaction and returns the
// sequential scans of large tables together with the statement that caused them.
export async function sequentialScans(pool:Pool,statements:readonly Statement[],large:readonly string[]) {
  const client = await pool.connect();
  const seen = new Set<string>();
  const scans:{relation:string;sql:string}[] = [];
  try {
    for (const {text,values} of statements) {
      const sql = text.trim();
      if (!/^(SELECT|WITH|INSERT|UPDATE|DELETE)\b/i.test(sql) || seen.has(sql)) continue;
      seen.add(sql);
      await client.query('BEGIN');
      try {
        const {rows:[row]} = await client.query<{'QUERY PLAN':[{Plan:Plan}]}>('EXPLAIN (FORMAT JSON) '+sql,values);
        for (const node of nodes(row!['QUERY PLAN'][0].Plan))
          if (node['Node Type'] === 'Seq Scan' && large.includes(node['Relation Name']!))
            scans.push({relation:node['Relation Name']!,sql:sql.replace(/\s+/g,' ').slice(0,240)});
      } finally { await client.query('ROLLBACK'); }
    }
  } finally { client.release(); }
  assert.ok(seen.size > 0,'No statements were explained');
  return scans;
}
