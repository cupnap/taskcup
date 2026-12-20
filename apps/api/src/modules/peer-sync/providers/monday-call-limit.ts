import {z} from 'zod';
import {SourceFailure,type DailyCalls} from '../project-source';
import type {MondayClient} from './monday-http';
import {mondayId} from './monday-shapes';

// https://developer.monday.com/api-reference/docs/rate-limits, "Daily call limit".
const planCalls=new Map([['free',200],['basic',1000],['standard',1000],['pro',10_000],['trial',10_000],['enterprise',25_000]]);
const smallest=Math.min(...planCalls.values());
const tier=z.string().nullish();
const account=z.object({account:z.object({id:mondayId,tier,plan:z.object({tier}).nullish()}).nullish()});
const calls=z.number().int().positive().nullish();
const daily=z.object({platform_api:z.object({daily_limit:z.object({base:calls,total:calls}).nullish()}).nullish()});

// https://developer.monday.com/api-reference/reference/platform-api gives the limit with its extensions, and
// https://developer.monday.com/api-reference/reference/account the plan. An unknown plan counts as the smallest one.
export async function mondayDailyCalls(client:MondayClient):Promise<DailyCalls> {
  // A retry delay on optional metadata applies to that query. Board calls enforce their own quota pause.
  let degraded=false;
  async function allowed<T>(ask:()=>Promise<T>) {
    try {return await ask();}
    catch (error) {
      // Lack of access to usage statistics is normal outside Enterprise. Only temporary failures shorten the cache.
      if (!(error instanceof SourceFailure) || error.reason==='retry') degraded=true;
      return undefined;
    }
  }
  const owner=(await allowed(()=>client.query(account,'query TaskcupAccount { account { id tier plan { tier } } }',{})))?.account;
  const limit=(await allowed(()=>client.query(daily,'query TaskcupCallLimit { platform_api { daily_limit { base total } } }',{})))?.platform_api?.daily_limit;
  const plan=owner?.plan?.tier??owner?.tier;
  return {degraded,account:owner?.id??null,limit:limit?.total??limit?.base??planCalls.get(plan?.toLowerCase()??'')??smallest};
}
