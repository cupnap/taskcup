import pg, {type Pool} from 'pg';

export type CapturedQuery = {sql:string;values:unknown[];settings:string[]};
export type PlanNode = {
  'Node Type':string;'Relation Name'?:string;'Index Name'?:string;'Index Cond'?:string;'Recheck Cond'?:string;
  'Sort Method'?:string;'Subplan Name'?:string;'Actual Loops':number;'Actual Rows':number;Plans?:PlanNode[];
  'Shared Hit Blocks'?:number;'Shared Read Blocks'?:number;
};
type Query = (this:object, ...args:unknown[]) => unknown;
type Connection = {connectionParameters?:{application_name?:string}};

// Records the read statements a request sends through the query pool, with
// the session settings in force for each, so their plans can be inspected.
export async function captureQueries(application:string, work:() => Promise<unknown>) {
  const captured:CapturedQuery[] = [];
  const settings = new WeakMap<object,string[]>();
  const prototype = pg.Client.prototype as unknown as {query:Query};
  const original = prototype.query;
  prototype.query = function(...args) {
    const sql = typeof args[0] === 'string' ? args[0] : '';
    if ((this as Connection).connectionParameters?.application_name === application) {
      if (/^BEGIN/i.test(sql)) settings.set(this,[]);
      else if (/^SET LOCAL/i.test(sql)) settings.get(this)?.push(sql);
      else if (/^\s*(WITH|SELECT)\b/i.test(sql) && !/advisory|set_config/.test(sql))
        captured.push({sql,values:(args[1] as unknown[] | undefined) ?? [],settings:[...settings.get(this) ?? []]});
    }
    return original.apply(this,args);
  };
  try {
    await work();
  } finally {
    prototype.query = original;
  }
  return captured;
}

export async function analyzedPlan(pool:Pool, query:CapturedQuery, buffers = false) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL jit=off");
    await client.query("SET LOCAL work_mem='32MB'");
    for (const setting of query.settings) await client.query(setting);
    const options = buffers ? 'ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON' : 'ANALYZE, FORMAT JSON';
    const {rows:[row]} = await client.query<{'QUERY PLAN':[{Plan:PlanNode}]}>('EXPLAIN (' + options + ') ' + query.sql,query.values);
    return row!['QUERY PLAN'][0].Plan;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

export function planNodes(plan:PlanNode):PlanNode[] {
  return [plan,...(plan.Plans ?? []).flatMap(planNodes)];
}
