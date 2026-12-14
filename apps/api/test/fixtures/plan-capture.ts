import pg from 'pg';

export type PlanNode={'Node Type':string;'Relation Name'?:string;'Index Name'?:string;'Actual Rows'?:number;'Actual Loops'?:number;
  'Rows Removed by Filter'?:number;'Shared Hit Blocks'?:number;'Shared Read Blocks'?:number;'Sort Method'?:string;Plans?:PlanNode[]};
type Query=(...args:unknown[])=>unknown;

export const planNodes=(plan:PlanNode):PlanNode[]=>[plan,...(plan.Plans??[]).flatMap(planNodes)];
export const planBuffers=(plan:PlanNode)=>(plan['Shared Hit Blocks']??0)+(plan['Shared Read Blocks']??0);
export const rowsRead=(plan:PlanNode,relation:string)=>planNodes(plan).filter(node=>node['Relation Name']===relation)
  .reduce((sum,node)=>sum+((node['Actual Rows']??0)+(node['Rows Removed by Filter']??0))*(node['Actual Loops']??1),0);

// Runs EXPLAIN (ANALYZE, BUFFERS) for each read query that matches, with the same parameters on the same connection.
export async function capturePlans<T>(matches:RegExp,work:()=>Promise<T>) {
  const prototype=pg.Client.prototype as unknown as {query:Query};
  const original=prototype.query;
  const plans:{sql:string;plan:PlanNode}[]=[];
  prototype.query=function(this:pg.Client,...args:unknown[]) {
    const [first,second]=args;
    const sql=typeof first==='string'?first:(first as {text?:string}|undefined)?.text;
    const values=typeof first==='string'?second:(first as {values?:unknown[]}|undefined)?.values;
    if (typeof sql!=='string' || !matches.test(sql) || !/^\s*(SELECT|WITH)\b/i.test(sql)) return original.apply(this,args);
    const explained=(async()=>{
      const result=await original.call(this,'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+sql,values) as {rows:{'QUERY PLAN':[{Plan:PlanNode}]}[]};
      plans.push({sql,plan:result.rows[0]!['QUERY PLAN'][0].Plan});
    })();
    // A pool passes a callback; run the query itself only after its plan was taken on the same client.
    const callback=args.at(-1);
    if (typeof callback==='function') {
      explained.then(()=>original.apply(this,args),error=>(callback as (error:unknown)=>void)(error));
      return undefined;
    }
    return explained.then(()=>original.apply(this,args));
  };
  try {
    return {result:await work(),plans};
  } finally {
    prototype.query=original;
  }
}
