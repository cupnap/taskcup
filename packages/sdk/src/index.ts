import {fetchWithRateLimitRetry} from './retry.js';

export type ClientOptions = {
  /** Taskcup's origin, for example https://taskcup.example.test. */
  baseUrl:string;
  token?:string;
  oauthAccessToken?:string;
  oauthClient?:{id:string;secret:string};
  jiraUsername?:string;
  sessionToken?:string;
  /** Use the browser's same-origin session cookie. */
  browserSession?:boolean;
  fetch?:typeof fetch;
  timeoutMs?:number;
};
export type OperationContract = {input:object;output:unknown};
export type OperationDetails = {
  method:string;
  template:string;
  server:string;
  security:string[];
  credentialsOptional:boolean;
  binds:{location:'path'|'query'|'header';name:string;required:boolean}[];
  body?:{media:string;required:boolean;files?:string[]};
  accept?:string;
};
type TransportOptions = {signal?:AbortSignal;accept?:string};
type InputArguments<C extends OperationContract> = {} extends C['input']
  ? [input?:C['input'] & TransportOptions]
  : [input:C['input'] & TransportOptions];
type Input = TransportOptions & {
  path?:Record<string,unknown>;
  query?:Record<string,unknown>;
  headers?:Record<string,unknown>;
  body?:unknown;
};
export type TaskcupResponse<T> = {data:T;status:number;headers:Headers};

export class TaskcupHttpError extends Error {
  constructor(readonly status:number, readonly headers:Headers, readonly code?:string) {
    super('Taskcup API returned '+status+(code ? ' ('+code+')' : ''));
    this.name = 'TaskcupHttpError';
  }
}

export function taskcupOrigin(baseUrl:string) {
  const url = new URL(baseUrl);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname!=='/')
    throw Error('TASKCUP_URL must be an HTTP(S) origin');
  return url.origin;
}

function scalar(value:unknown):string {
  if (typeof value==='string' || typeof value==='number' || typeof value==='boolean') return String(value);
  if (value===null) return '';
  throw Error('Parameter values must be strings, numbers or booleans');
}
function fieldValues(value:unknown):string[] {
  return (Array.isArray(value) ? value : [value]).map(scalar);
}

function requestUrl(origin:string, operation:OperationDetails, path:Input['path'], query:Input['query']) {
  const encoded = operation.template.replace(/{([^{}]+)}/g,(_part,key:string)=>{
    const value = path && Object.hasOwn(path,key) ? path[key] : undefined;
    if (value===undefined) throw Error('Missing required path parameter '+key);
    const segment = scalar(value);
    if (!segment || segment==='.' || segment==='..') throw Error('Invalid path parameter '+key);
    return encodeURIComponent(segment);
  });
  const joined = operation.server.replace(/\/$/,'')+encoded;
  if (!joined.startsWith('/') || joined.startsWith('//') || /[?#\\]/.test(joined))
    throw Error('Invalid OpenAPI path or server');
  const url = new URL(joined,origin);
  if (url.origin!==origin || url.pathname!==joined) throw Error('Invalid OpenAPI path or server');
  for (const [key,value] of Object.entries(query ?? {})) {
    if (value===undefined) continue;
    for (const literal of fieldValues(value)) url.searchParams.append(key,literal);
  }
  return url;
}

function basic(id:string, password:string) {
  if (id.includes(':')) throw Error('Basic authentication usernames cannot contain a colon');
  const bytes = new TextEncoder().encode(id+':'+password);
  return 'Basic '+btoa(Array.from(bytes, value=>String.fromCharCode(value)).join(''));
}

function setHeader(headers:Headers, name:string, value:string) {
  try {
    headers.set(name,value);
  } catch {
    throw Error('Invalid Taskcup request header');
  }
}

function applyCredentials(options:ClientOptions, operation:OperationDetails, headers:Headers) {
  const allowed = new Set(operation.security);
  const actual = options.oauthAccessToken && allowed.has('oauth2') ? 'oauth2'
    : options.jiraUsername && options.token && allowed.has('jiraTokenBasic') ? 'jiraTokenBasic'
    : options.token && allowed.has('bearerAuth') ? 'bearerAuth'
    : options.oauthClient && allowed.has('oauthClientBasic') ? 'oauthClientBasic'
    : (options.sessionToken || options.browserSession) && allowed.has('cookieAuth') ? 'cookieAuth' : undefined;
  switch (actual) {
    case 'oauth2': setHeader(headers,'Authorization','Bearer '+options.oauthAccessToken!); break;
    case 'bearerAuth': setHeader(headers,'Authorization','Bearer '+options.token!); break;
    case 'jiraTokenBasic': setHeader(headers,'Authorization',basic(options.jiraUsername!,options.token!)); break;
    case 'oauthClientBasic': setHeader(headers,'Authorization',basic(options.oauthClient!.id,options.oauthClient!.secret)); break;
    case 'cookieAuth':
      if (options.sessionToken) setHeader(headers,'Cookie','taskcup_session='+options.sessionToken);
      break;
    default:
      if (allowed.size>0 && !operation.credentialsOptional) throw Error('Set credentials supported by this Taskcup operation');
  }
  return actual;
}

function formBody(input:unknown, kind:'multipart/form-data'|'application/x-www-form-urlencoded') {
  if (kind==='multipart/form-data' && input instanceof FormData) return input;
  if (typeof input!=='object' || input===null || Array.isArray(input)) throw Error('A form body requires named fields');
  const data = kind==='multipart/form-data' ? new FormData() : new URLSearchParams();
  for (const [key,value] of Object.entries(input)) {
    if (value===undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      if (data instanceof FormData && item instanceof Blob) data.append(key,item);
      else data.append(key,scalar(item));
    }
  }
  return data;
}

function serializedBody(input:Input, operation:OperationDetails, headers:Headers) {
  if (input.body===undefined) return;
  const media = operation.body?.media ?? 'application/json';
  if (media==='multipart/form-data' || media==='application/x-www-form-urlencoded') return formBody(input.body,media);
  setHeader(headers,'Content-Type',media);
  return media.startsWith('text/') ? scalar(input.body) : JSON.stringify(input.body);
}

function validateInput(operation:OperationDetails, input:Input) {
  for (const binding of operation.binds) {
    const container = input[binding.location==='header' ? 'headers' : binding.location];
    if (binding.required && (!container || !Object.hasOwn(container,binding.name) || container[binding.name]===undefined))
      throw Error('Missing required '+binding.location+' parameter '+binding.name);
  }
  if (operation.body?.required && input.body===undefined) throw Error('Missing required request body');
}

async function responseCode(response:Response) {
  if (!response.headers.get('Content-Type')?.includes('json')) return;
  try {
    const parsed:unknown = await response.json();
    if (!parsed || typeof parsed!=='object' || !('error' in parsed)) return;
    const error = parsed.error;
    if (error && typeof error==='object' && 'code' in error && typeof error.code==='string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code))
      return error.code;
  } catch {
    return;
  }
}
async function responseData(response:Response, method:string, accept?:string):Promise<unknown> {
  if (!response.body || response.headers.get('Content-Length')==='0' ||
      response.status===204 || response.status===205 || response.status>=300 || method==='HEAD') return;
  if (accept==='application/octet-stream') return response.arrayBuffer();
  const media = response.headers.get('Content-Type') ?? '';
  if (media.includes('json')) return response.json().catch(()=>{
    throw Error('Taskcup returned invalid JSON');
  });
  return media.startsWith('text/') || media.includes('xml') ? response.text() : response.arrayBuffer();
}

export async function executeOperation(options:ClientOptions, operation:OperationDetails, input:Input = {}):Promise<TaskcupResponse<unknown>> {
  const origin = taskcupOrigin(options.baseUrl);
  validateInput(operation,input);
  const url = requestUrl(origin,operation,input.path,input.query);
  const headers = new Headers();
  for (const [name,value] of Object.entries(input.headers ?? {})) {
    if (value!==undefined) setHeader(headers,name,fieldValues(value).join(','));
  }
  const auth = applyCredentials(options,operation,headers);
  const accept = input.accept ?? operation.accept;
  if (accept) setHeader(headers,'Accept',accept);
  const needsCsrf = !['GET','HEAD','OPTIONS'].includes(operation.method) && (auth==='cookieAuth' || !auth);
  if (needsCsrf) {
    headers.set('Origin',origin);
    headers.set('X-Taskcup-Request','1');
  }
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30000);
  const response = await fetchWithRateLimitRetry(options.fetch ?? fetch,url,{
    method:operation.method,headers,body:serializedBody(input,operation,headers),
    credentials:auth==='cookieAuth' && options.browserSession ? 'same-origin' : 'omit',
    signal:input.signal ? AbortSignal.any([input.signal,timeout]) : timeout,
    redirect:'manual',
  });
  if (response.status<200 || response.status>=400) throw new TaskcupHttpError(response.status,response.headers,await responseCode(response));
  return {data:await responseData(response,operation.method,accept),status:response.status,headers:response.headers};
}

export function createClient<Contracts extends Record<string,OperationContract>>(
  options:ClientOptions, operations:Record<keyof Contracts,OperationDetails>,
) {
  return {
    async request<K extends keyof Contracts>(operation:K,...[input]:InputArguments<Contracts[K]>) {
      if (!Object.hasOwn(operations,operation)) throw Error('Unknown Taskcup operation');
      return await executeOperation(options,operations[operation],input as Input|undefined) as TaskcupResponse<Contracts[K]['output']>;
    },
  };
}
