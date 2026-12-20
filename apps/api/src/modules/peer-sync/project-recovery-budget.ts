import {AsyncLocalStorage} from 'node:async_hooks';
import type {IncomingHttpHeaders} from 'node:http';
import type {Database} from '../../core';
import {siteOutbound} from '../../core/outbound';
import {SourceFailure} from './project-source';

type Connection={source:string;provider:string;generation?:number};
type Budget=Connection & {db:Database;paid:number};
const budgets=new AsyncLocalStorage<Budget>();
const turn=30_000;

// Half of a published limit, and never more than 50 requests in one turn.
const half=(limit:number,period:number)=>Math.max(turn/50,2*period/limit);

// The price of one request in milliseconds of the connection's time.
function price(provider:string,headers:IncomingHttpHeaders={}) {
  const number=(key:string)=>{
    const value=headers[key];
    return typeof value==='string' && /^[1-9]\d{0,8}$/u.test(value)?Number(value):undefined;
  };
  switch (provider) {
    case 'clickup':return half(number('x-ratelimit-limit')??100,60_000);
    case 'trello':return half(number('x-rate-limit-api-token-max')??100,number('x-rate-limit-api-token-interval-ms')??10_000);
    case 'linear':return half(number('x-ratelimit-requests-limit')??2500,3_600_000);
    case 'gitlab':return half(number('ratelimit-limit')??20,60_000);
    case 'github':return half(number('x-ratelimit-limit')??1200,3_600_000);
    // Neither publishes a limit. One request a second, never in parallel.
    case 'youtrack':case 'redmine':return 1000;
    // https://learn.microsoft.com/azure/devops/integrate/concepts/rate-limits: 200 units in five minutes. The price of
    // a request is not published, so 150 requests stay below the limit even at a whole unit each.
    case 'azure-devops':return 2000;
    // https://developer.monday.com/api-reference/docs/rate-limits: the smallest plan has 200 calls a day. Recovery takes a quarter.
    case 'monday':return 86_400_000/50;
    // https://developers.asana.com/docs/rate-limits: 150 requests a minute on the free plan. Recovery takes a third.
    case 'asana':return 1200;
    default:return 6000;
  }
}

// Only a whole page starts or waits. Requests beyond the turn become a debt that
// later pages wait out, so the local allowance never interrupts a page.
// A turn that began with an earlier token (generation) does not start one.
export async function withinRecoveryBudget(db:Database,{source,provider,generation}:Connection,read:()=>Promise<void>) {
  const paid=price(provider);
  const started=await db.pool.query<{generation:number}>(`INSERT INTO peer_project_recovery_limits AS l(source_site_id,next_at)
    VALUES($1,clock_timestamp()+$2*interval '1 millisecond') ON CONFLICT(source_site_id) DO UPDATE
    SET next_at=greatest(l.next_at,clock_timestamp())+$2*l.pace*interval '1 millisecond'
    WHERE l.generation=coalesce($4,l.generation) AND l.next_at<=clock_timestamp()+greatest(0,$3-$2*l.pace)*interval '1 millisecond'
    RETURNING generation`,[source,paid,turn,generation]);
  if (!started.rows[0]) return false;
  await budgets.run({db,source,provider,paid,generation:started.rows[0].generation},read);
  return true;
}

async function metered<T extends {status:number;headers:IncomingHttpHeaders}>(send:()=>Promise<T>) {
  const budget=budgets.getStore();
  if (!budget) return send();
  const reply=await send().catch(()=>undefined);
  const limited=reply?.status===429 || reply?.headers['retry-after']!==undefined;
  await budget.db.pool.query(`UPDATE peer_project_recovery_limits SET
    next_at=greatest(next_at,clock_timestamp())+$2*pace*interval '1 millisecond',
    pace=CASE WHEN $3 THEN least(32,pace*2) ELSE greatest(1,pace*0.97) END WHERE source_site_id=$1 AND generation=$4`,
  [budget.source,price(budget.provider,reply?.headers)-budget.paid,limited,budget.generation]);
  budget.paid=0;
  if (!reply) throw new SourceFailure('retry');
  return reply;
}

// A page may need several list requests, attachment downloads and audience checks.
export function sourceOutbound(pool:Database['pool']) {
  const client=siteOutbound(pool);
  return {
    request:(...args:Parameters<typeof client.request>)=>metered(()=>client.request(...args)),
    download:(...args:Parameters<typeof client.download>)=>metered(()=>client.download(...args)),
  };
}
