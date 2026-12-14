import { ApiError } from '../../core';
import type { OutboundClient } from '../../core/outbound';
import type { ApiHeaders, ApiQuery, ProviderApi, VcsAdapter } from './provider';
import { header } from './provider';

// A pause relative to the database clock, optionally bounded by an absolute
// time from the provider. Node clocks never decide when a retry is due.
export type RetryAt = {afterMs:number; notBefore?:Date};

export class ProviderFailure extends Error {
  constructor(readonly code:string, readonly retry = false, readonly retryAt?:RetryAt, readonly status?:number) {
    super(code);
  }
}

export function retryNoSooner(afterMs:number, retry?:RetryAt):RetryAt {
  return {afterMs:Math.max(afterMs,retry?.afterMs ?? 0),notBefore:retry?.notBefore};
}

export function retryAtSql(after:number, notBefore:number) {
  return `greatest(clock_timestamp()+$${after}::double precision*interval '1 millisecond',$${notBefore}::timestamptz)`;
}

export function retryAtParams(retry:RetryAt) {
  return [retry.afterMs,retry.notBefore ?? null] as const;
}

function retryTime(headers:Parameters<typeof header>[0]):RetryAt {
  const retry = header(headers,'retry-after');
  if (retry) {
    if (/^\d{1,10}$/.test(retry)) return {afterMs:Math.max(1000,Number(retry)*1000)};
    const timestamp = Date.parse(retry);
    if (Number.isFinite(timestamp)) return {afterMs:1000,notBefore:new Date(timestamp)};
  }
  const reset = header(headers,'x-ratelimit-reset') ?? header(headers,'ratelimit-reset');
  if (reset && /^\d{1,13}$/.test(reset)) {
    const number = Number(reset);
    if (number > 1e9) return {afterMs:1000,notBefore:new Date(number > 1e12 ? number : number*1000)};
    return {afterMs:Math.max(1000,number*1000)};
  }
  return {afterMs:60000};
}

export function createProviderApi(
  client:OutboundClient, baseUrl:string, adapter:VcsAdapter, token:string, signal:AbortSignal,
  heartbeat?:() => Promise<void>,
  deferUntil?:(retry:RetryAt) => Promise<void>,
):ProviderApi {
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/$/,'');
  let delayed:{retry:RetryAt; until:number}|undefined;
  return {
    get base() { return new URL(base); },
    async get(path:string | URL, query?:ApiQuery, extra?:ApiHeaders) {
      signal.throwIfAborted();
      const remaining = delayed ? delayed.until-performance.now() : 0;
      if (delayed && (remaining>0 || (delayed.retry.notBefore?.getTime() ?? 0)>Date.now()))
        throw new ProviderFailure('VCS_RATE_LIMIT',true,{...delayed.retry,afterMs:Math.max(0,remaining)});
      let url:URL;
      try {
        if (path instanceof URL) url = new URL(path);
        else if (path.startsWith('/') && !path.startsWith('//')) url = new URL(base.origin+prefix+path);
        else throw Error();
        if (url.origin!==base.origin || url.username || url.password || url.hash ||
          prefix && !url.pathname.startsWith(prefix+'/')) throw Error();
        for (const [key,value] of Object.entries(query ?? {})) url.searchParams.set(key,String(value));
      } catch {
        throw new ProviderFailure('VCS_RESPONSE');
      }
      await heartbeat?.();
      let result;
      try {
        result = await client.request(url.href,{headers:{accept:'application/json',...extra,...adapter.auth(token)}});
      } catch (error) {
        if (error instanceof ApiError && [400,503].includes(error.getStatus()))
          throw new ProviderFailure('VCS_ADDRESS');
        const at = {afterMs:2000};
        await deferUntil?.(at);
        throw new ProviderFailure('VCS_UNAVAILABLE',true,at);
      }
      signal.throwIfAborted();
      const {headers,status,body} = result;
      const exhausted = (header(headers,'x-ratelimit-remaining') ?? header(headers,'ratelimit-remaining')) === '0';
      if (status===429 || status===403 && (exhausted || header(headers,'retry-after') || /secondary rate limit/i.test(body.toString()))) {
        const at = retryTime(headers);
        await deferUntil?.(at);
        throw new ProviderFailure('VCS_RATE_LIMIT',true,at);
      }
      if (status===401 || status===403) throw new ProviderFailure('VCS_AUTH');
      if (status < 200 || status >= 300) throw new ProviderFailure('VCS_REMOTE',status>=500,undefined,status);
      if (exhausted) {
        const retry = retryTime(headers);
        delayed = {retry,until:performance.now()+retry.afterMs};
        await deferUntil?.(retry);
      }
      let data:unknown;
      try { data = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body)); }
      catch { throw new ProviderFailure('VCS_RESPONSE'); }
      return {data,headers,url};
    },
  };
}
