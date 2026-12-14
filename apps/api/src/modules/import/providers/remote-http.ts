import {setTimeout as sleep} from 'node:timers/promises';
import {importProviderSourceIdSchema,type ImportProvider,type ImportProviderSourcePage} from '@taskcup/shared';
import {ApiError} from '../../../core/errors';
import type {OutboundClient, OutboundResponse} from '../../../core/outbound';
import {outboundUrl} from '../../../core/outbound-policy';
import {object, reference, text, url} from './fields';

export type ProviderAuth = {token:string;account?:string};
type Query = Record<string,string|number|boolean|undefined>;
export type Browse = {parent?:string;cursor?:string;limit:number};
export type ProviderPage = {rows:unknown[];next?:string};
export type ProviderResponse = {data:unknown;headers:OutboundResponse['headers']};
export type ProviderRemoteState = {
  start:{cursor:string|null;page:number};
  completePage:(page:number,next?:string)=>Promise<void>;
  read:(page:number,key:string)=>Promise<ProviderResponse|undefined>;
  save:(page:number,key:string,response:ProviderResponse)=>Promise<void>;
  visited:(page:number,ids:readonly string[])=>Promise<ReadonlySet<string>>;
};
export type Source = ImportProviderSourcePage['items'][number];
export type Sources = {items:Source[];next?:string};
export const pageLimit = 50;
const maxIssuePages = 10_000;

export const sourceError = () => new ApiError(400,'IMPORT_PROVIDER_SOURCE','Select a source from the connected provider');
export const responseError = () => new ApiError(502,'IMPORT_PROVIDER_RESPONSE','The provider returned an invalid response');
export const redirectError = () => new ApiError(400,'IMPORT_PROVIDER_REDIRECT',
  'The provider moved this address to another host. Update the connection address');
const redirects = new Set([301,302,307,308]);
export const authError = () => new ApiError(400,'IMPORT_PROVIDER_AUTH','The provider rejected the supplied credentials');

const defaults:Partial<Record<ImportProvider,string>> = {
  trello:'https://api.trello.com', asana:'https://app.asana.com', monday:'https://api.monday.com',
  clickup:'https://api.clickup.com', github:'https://api.github.com',
};
const prefixes = {trello:'/1',asana:'/api/1.0',monday:'/v2',clickup:'/api/v2',bugzilla:'/rest',mantis:'/api/rest',pivotal:'/services/v5'};

export function providerBase(provider:ImportProvider,supplied?:string) {
  const value = supplied ?? defaults[provider];
  if (!value) throw new ApiError(400,'INVALID_INPUT','Enter the provider instance address');
  const parsed = outboundUrl(value);
  if (parsed.search || parsed.hash || (parsed.protocol !== 'https:' &&
      !(process.env.NODE_ENV === 'test' && parsed.hostname === '127.0.0.1')))
    throw new ApiError(400,'INVALID_INPUT','Enter a secure provider address without query parameters');
  let path = parsed.pathname.replace(/\/+$/,'');
  if (provider==='fogbugz') path = path.replace(/\/f\/api\/0\/jsonapi$/,'');
  const prefix = prefixes[provider as keyof typeof prefixes] ?? '';
  return parsed.origin + path + (path.endsWith(prefix) ? '' : prefix);
}

export function checkProviderAuth(provider:ImportProvider,auth:ProviderAuth) {
  const needsAccount = provider === 'trello' || provider === 'trac';
  if (needsAccount !== Boolean(auth.account) || (provider === 'trello' &&
      (!/^[\w-]+$/.test(auth.token) || !/^[\w-]+$/.test(auth.account!))) ||
      (provider === 'trac' && auth.account!.includes(':')))
    throw new ApiError(400,'INVALID_INPUT','Enter the required credentials for this provider');
}

export function providerHeaders(provider:ImportProvider,auth:ProviderAuth):Record<string,string> {
  switch (provider) {
    case 'trello': return {authorization:`OAuth oauth_consumer_key="${auth.account}", oauth_token="${auth.token}"`};
    case 'trac': return {authorization:'Basic '+Buffer.from(auth.account+':'+auth.token).toString('base64')};
    case 'monday': case 'mantis': return {authorization:auth.token};
    case 'clickup': return {authorization:auth.token.startsWith('pk_') ? auth.token : 'Bearer '+auth.token};
    case 'github': return {authorization:'Bearer '+auth.token,accept:'application/vnd.github+json'};
    case 'bugzilla': return {'x-bugzilla-api-key':auth.token};
    case 'redmine': return {'x-redmine-api-key':auth.token};
    case 'pivotal': return {'x-trackertoken':auth.token};
    case 'fogbugz': return {};
    default: return {authorization:'Bearer '+auth.token};
  }
}

export function providerAttachment(provider:ImportProvider,base:string,uri:string) {
  const root = new URL(base);
  const target = outboundUrl(uri);
  if (target.origin !== root.origin) return false;
  const path = target.pathname.slice(root.pathname.replace(/\/$/,'').length);
  if (!target.pathname.startsWith(root.pathname.replace(/\/$/,'')) || /%(?:2f|5c)/i.test(path)) return false;
  if (provider === 'trello') return /^\/cards\/[\w-]+\/attachments\/[\w-]+\/download\/[^/]+$/.test(path);
  if (provider === 'redmine') return /^\/attachments\/download\/[1-9]\d*\/[^/]+$/.test(path);
  return false;
}

export function entries(input:unknown):unknown[] {
  if (!Array.isArray(input)) throw responseError();
  return input as unknown[];
}

export function source(id:unknown,name:unknown,selectable = true):Source {
  const key = reference(id);
  const label = text(name)?.trim();
  if (!key || !label || !importProviderSourceIdSchema.safeParse(key).success || /[\0\p{Cs}]/u.test(label)) throw responseError();
  return {id:key,name:label.slice(0,255).replace(/[\uD800-\uDBFF]$/u,''),selectable};
}

export const namedSource = (item:unknown) => source(object(item).id,object(item).name);

// A malformed provider item is left out, so the rest of the page stays usable; a page with nothing usable is a provider error.
export function usableItems<T,R>(rows:readonly T[],read:(row:T)=>R):R[] {
  const usable = rows.flatMap(row => {
    try { return [read(row)]; }
    catch (error) {
      if (error instanceof ApiError && (error.getResponse() as {error:{code:string}}).error.code === 'IMPORT_PROVIDER_RESPONSE') return [];
      throw error;
    }
  });
  if (rows.length && !usable.length) throw responseError();
  return usable;
}

export function numericSource(input:string) {
  if (!/^\d{1,40}$/.test(input) || /^0+$/.test(input)) throw sourceError();
  return input;
}

export function scopeId(input:string|undefined,prefix:string) {
  if (!input?.startsWith(prefix+':')) throw sourceError();
  return numericSource(input.slice(prefix.length+1));
}

export function pageNumber(cursor:string|undefined,first = 1) {
  if (cursor === undefined) return first;
  const number = Number(cursor);
  if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(number) || number < first || number > 1_000_000)
    throw sourceError();
  return number;
}

export function sliced(rows:Source[],{cursor,limit}:Browse):Sources {
  const start = pageNumber(cursor,0);
  const end = start+limit;
  return {items:rows.slice(start,end),next:end<rows.length ? String(end) : undefined};
}

export function offsetPage(rows:unknown[],cursor:string|undefined,limit:number,total?:unknown):ProviderPage {
  const offset = pageNumber(cursor,0);
  const end = offset+rows.length;
  return {rows,next:rows.length && (typeof total === 'number' ? end<total : rows.length===limit) ? String(end) : undefined};
}

export async function* pages(load:(cursor?:string)=>Promise<ProviderPage>) {
  let cursor:string|undefined;
  const seen = new Set<string>();
  for (let count=0;count<10_000;count++) {
    const result = await load(cursor);
    yield* result.rows;
    if (result.next === undefined) return;
    if (seen.has(result.next)) throw responseError();
    seen.add(result.next);
    cursor = result.next;
  }
  throw new ApiError(400,'IMPORT_PROVIDER_LIMIT','The provider source exceeds the maximum number of pages');
}

export async function allPages(load:(cursor?:string)=>Promise<ProviderPage>) {
  const rows:unknown[] = [];
  for await (const row of pages(load)) {
    rows.push(row);
    if (rows.length > 10_000) throw new ApiError(400,'IMPORT_PROVIDER_LIMIT','One issue has too many related records');
  }
  return rows;
}

function retryDelay(response:OutboundResponse) {
  const header = response.headers['retry-after'];
  const epoch = response.headers['x-ratelimit-reset'];
  const milliseconds = typeof header === 'string'
    ? /^\d+$/.test(header) ? Number(header)*1000 : Date.parse(header)-Date.now()
    : epoch && /^\d+$/.test(String(epoch)) ? Number(epoch)*1000-Date.now() : NaN;
  return Number.isFinite(milliseconds) ? Math.max(0,milliseconds) : 500;
}

export function rateLimit(delay:number) {
  return new ApiError(503,'IMPORT_PROVIDER_RATE_LIMIT','The provider rate limit has been reached',
    {retryAfterSeconds:Math.min(2147483647,Math.max(1,Math.ceil(delay/1000)))});
}

export class ProviderHttp {
  private page = -1;
  private resumeAt = 0;

  constructor(private readonly client:OutboundClient, private readonly provider:ImportProvider,
    private readonly base:string, private readonly auth:ProviderAuth, private readonly signal?:AbortSignal,
    private readonly stillConnected?:()=>Promise<void>,private readonly remote?:ProviderRemoteState) {}

  async *issuePages(load:(cursor?:string)=>Promise<ProviderPage>,maxPages = maxIssuePages) {
    let cursor = this.remote?.start.cursor ?? undefined;
    const seen = new Set<string>();
    if (cursor !== undefined) seen.add(cursor);
    for (this.page=this.remote?.start.page ?? 0;this.page<maxPages;this.page++) {
      const {rows,next} = await load(cursor);
      yield* rows;
      if (next !== undefined && (seen.has(next) || this.remote && !this.safeCursor(next))) throw responseError();
      await this.remote?.completePage(this.page,next);
      if (next === undefined) return;
      seen.add(next);
      cursor = next;
    }
    throw new ApiError(400,'IMPORT_PROVIDER_LIMIT','The provider source exceeds the maximum number of pages');
  }

  // An offset can move when an earlier issue is removed. Revisit the list from
  // the start after a multipage traversal, retaining the original snapshot IDs.
  reconciledIssuePages(load:(cursor?:string)=>Promise<ProviderPage>,key:(row:unknown)=>string) {
    const prefix = 'verify:';
    const local = new Set<string>();
    return this.issuePages(async cursor => {
      const verifying = cursor?.startsWith(prefix) ?? false;
      const page = await load(verifying ? cursor?.slice(prefix.length) || undefined : cursor);
      if (!verifying && page.next !== undefined && this.page+1 >= maxIssuePages)
        throw new ApiError(400,'IMPORT_PROVIDER_LIMIT','The provider source exceeds the maximum number of pages');
      const unique = new Map(page.rows.map(row => [key(row),row]));
      const visited = this.remote ? await this.visited([...unique.keys()]) : local;
      const rows:unknown[] = [];
      for (const [id,row] of unique) {
        if (visited.has(id)) continue;
        rows.push(row);
        if (!this.remote) local.add(id);
      }
      if (verifying) return {rows,next:page.next === undefined ? undefined : prefix+page.next};
      return {rows,next:page.next ?? (cursor === undefined ? undefined : prefix)};
    },2*maxIssuePages);
  }

  private safeCursor(cursor:string) {
    const credentials = this.provider==='trello' ? [this.auth.token,this.auth.account!] : [this.auth.token];
    return cursor.length<=8192 && !/[\u0000\uD800-\uDFFF]/u.test(cursor) && credentials.every(value =>
      [value,encodeURIComponent(value)].every(secret => secret.length>=8 ? !cursor.includes(secret) : cursor!==secret));
  }

  async visited(ids:readonly string[]) {
    return await this.remote?.visited(this.page,ids) ?? new Set<string>();
  }

  get(path:string,query?:Query) { return this.request(path,query); }

  resourceUrl(value:unknown) { return url(value,this.base+'/'); }

  post(path:string,body:Record<string,unknown>) {
    const input = this.provider === 'fogbugz' ? {...body,token:this.auth.token} : body;
    return this.request(path,undefined,JSON.stringify(input));
  }

  private async request(path:string,query?:Query,body?:string):Promise<ProviderResponse> {
    let url = new URL(this.base+path);
    for (const [key,value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key,String(value));
    }
    const headers:Record<string,string> = {accept:'application/json',...providerHeaders(this.provider,this.auth),...(body && {'content-type':'application/json'})};
    const key = this.remote ? JSON.stringify([url.href,body]) : '';
    if (this.remote) {
      this.signal?.throwIfAborted();
      const saved = await this.remote.read(this.page,key);
      if (saved) return saved;
      if (this.resumeAt>Date.now()) throw rateLimit(this.resumeAt-Date.now());
    }
    for (let attempt=0,hops=0;;attempt++) {
      await this.stillConnected?.();
      const result = await this.client.request(url.href,{
        method:body === undefined ? 'GET' : 'POST',headers,body,signal:this.signal,maxRedirects:0,
      });
      await this.stillConnected?.();
      // A renamed repository or project answers with a permanent redirect on the same provider host.
      // Credentials are sent only there.
      if (redirects.has(result.status)) {
        const location = typeof result.headers.location === 'string' ? URL.parse(result.headers.location,url) : null;
        if (!location || location.origin !== new URL(this.base).origin || ++hops > 3) throw redirectError();
        url = location;
        continue;
      }
      if (result.status === 429 || (result.status === 403 &&
          (result.headers['x-ratelimit-remaining'] === '0' || result.headers['retry-after']))) {
        const delay = retryDelay(result);
        if (this.remote || attempt >= 2 || delay > 1000) throw rateLimit(delay);
        await sleep(delay,undefined,{signal:this.signal});
        continue;
      }
      if (result.status === 401 || result.status === 403) throw authError();
      if (result.status === 404) throw sourceError();
      if (result.status === 408 || result.status >= 500)
        throw new ApiError(503,'IMPORT_PROVIDER_UNAVAILABLE','The provider is temporarily unavailable');
      if (result.status < 200 || result.status >= 300) throw responseError();
      let data:unknown;
      try { data = JSON.parse(result.body.toString('utf8')); }
      catch { throw responseError(); }
      if (!this.remote) return {data,headers:result.headers};
      const response = {data,headers:{link:result.headers.link,'x-tracker-pagination-total':result.headers['x-tracker-pagination-total']}};
      // GraphQL can report a quota failure in a successful HTTP response.
      const errors = this.provider==='monday' ? object(data).errors : undefined;
      if (!Array.isArray(errors) || !errors.length) await this.remote.save(this.page,key,response);
      if (result.headers['x-ratelimit-remaining'] === '0') this.resumeAt = Date.now()+retryDelay(result);
      return response;
    }
  }
}
