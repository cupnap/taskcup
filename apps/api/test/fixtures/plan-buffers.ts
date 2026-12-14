import pg from 'pg';

type PlanNode = {'Node Type':string; 'Relation Name'?:string; 'Index Name'?:string; 'Actual Rows'?:number; 'Actual Loops'?:number;
  'Shared Hit Blocks'?:number; 'Shared Read Blocks'?:number; Plans?:PlanNode[]};
export type CapturedPlan = {sql:string; plan:PlanNode; buffers:number};

let sink:CapturedPlan[]|undefined;
let relations:RegExp|undefined;
const proto=pg.Client.prototype as unknown as {query:(...args:unknown[])=>unknown; __planBuffers?:boolean};
if (!proto.__planBuffers) {
  const original=proto.query;
  proto.__planBuffers=true;
  proto.query=function(this:pg.Client,...args:unknown[]) {
    const [first,second]=args;
    const text=typeof first==='string'?first:(first as {text?:string}|undefined)?.text;
    const values=(typeof first==='string'?second:(first as {values?:unknown[]}|undefined)?.values) as unknown[]|undefined;
    const target=sink;
    if (!target || typeof text!=='string' || !/^\s*(SELECT|WITH)\b/i.test(text) || !relations?.test(text) ||
      /\b(FOR UPDATE|FOR SHARE|FOR NO KEY|pg_advisory|nextval)\b/i.test(text) || args.some(arg=>typeof arg==='function'))
      return original.apply(this,args);
    const run=<T extends pg.QueryResultRow>(sql:string,bound?:unknown[])=>
      original.call(this,sql,bound) as Promise<pg.QueryResult<T>>;
    return (async()=>{
      const transaction=await run('SAVEPOINT plan_buffers').then(()=>true,()=>false);
      try {
        const {rows:[row]}=await run<{'QUERY PLAN':[{Plan:PlanNode}]}>(
          'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) '+text,values);
        const plan=row!['QUERY PLAN'][0].Plan;
        target.push({sql:text,plan,buffers:(plan['Shared Hit Blocks']??0)+(plan['Shared Read Blocks']??0)});
      } finally {
        if (transaction) await run('ROLLBACK TO SAVEPOINT plan_buffers').then(()=>run('RELEASE SAVEPOINT plan_buffers'));
      }
      return original.apply(this,args);
    })();
  };
}

export function planNodes(plan:PlanNode):PlanNode[] {
  return [plan,...(plan.Plans??[]).flatMap(planNodes)];
}

// Runs EXPLAIN ANALYZE before each matching read statement of the work and collects shared buffers.
export async function capturePlans<T>(tables:readonly string[],work:()=>Promise<T>) {
  const plans:CapturedPlan[]=[];
  sink=plans;
  relations=new RegExp('\\b('+tables.join('|')+')\\b');
  try {
    const result=await work();
    return {result,plans,buffers:plans.reduce((sum,plan)=>sum+plan.buffers,0)};
  } finally {
    sink=undefined;
  }
}
