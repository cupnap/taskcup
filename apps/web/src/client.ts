import { errorSchema, pluginRemoteTicketSchema, type Page } from '@taskcup/shared';
import {clearDeviceSession,deviceSessionRevision} from './pwa/browser';

export class RequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly details?: unknown,
    readonly reason?: string,
    readonly rateLimitReason?: string,
  ) {
    super(code);
  }
}

const maxRetries = 2;
const maxRetryDelayMs = 10_000;

function retryAfterMs(header: string | null) {
  if (!header) return Infinity;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  if (!/^[A-Za-z]{3,9}[, ]/.test(header)) return Infinity;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : Infinity;
}

async function retryDelay(method: string, response: Response) {
  if (method !== 'GET' || response.status !== 429) return undefined;
  const data: unknown = await response.clone().json().catch(() => undefined);
  const error = errorSchema.safeParse(data);
  if (!error.success) return undefined;
  const code = error.data.error.code;
  if (code !== 'TQL_BUSY' && code !== 'RATE_LIMITED') return undefined;
  const header = response.headers.get('Retry-After');
  const delay = code === 'TQL_BUSY' && header === null ? 1000 : retryAfterMs(header);
  return delay <= maxRetryDelayMs ? delay : undefined;
}

function waitForRetry(delay: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const cancel = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, delay);
    signal?.addEventListener('abort', cancel, {once: true});
  });
}

type ReadOptions = { background?: boolean; signal?: AbortSignal };
type PluginBridge = { installation: string; grant: string };
type RequestOptions = ReadOptions & { plugin?: PluginBridge; remoteGrant?: string; headers?: Record<string, string> };

export type MutationDetail = {method: string; path: string};

// Views that mirror server state, such as sidebar shortcuts, refresh after the page changes it.
function announceMutation(method: string, path: string, plugin?: PluginBridge) {
  if (method === 'GET' || plugin || typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<MutationDetail>('taskcup:mutated', {detail: {method, path}}));
}

export type AdminVerificationRequest = {readOnly: boolean; settle?: (verified: boolean) => void};

function administratorVerified(method: string) {
  return new Promise<boolean>(resolve => {
    const readOnly = method === 'GET';
    const unhandled = window.dispatchEvent(new CustomEvent<AdminVerificationRequest>('taskcup:admin-verification', {
      cancelable: true, detail: {readOnly, ...(!readOnly && {settle: resolve})},
    }));
    if (readOnly || unhandled) resolve(false);
  });
}

async function request<T>(
  path: string,
  method = 'GET',
  body?: unknown,
  options: RequestOptions = {},
  read?: (response: Response) => Promise<T>,
): Promise<T> {
  const {plugin} = options;
  const sessionRevision = plugin ? undefined : deviceSessionRevision();
  let response: Response;
  try {
    const multipart = body instanceof FormData;
    const headers: Record<string, string> = {
      ...options.headers,
      ...(method !== 'GET' && {
        ...(!multipart && {'Content-Type': 'application/json'}),
        'X-Taskcup-Request': '1',
      }),
    };
    const language = globalThis.document?.documentElement.lang;
    if (language) headers['Accept-Language'] = language;
    if (options.background || (method === 'GET' && plugin)) headers['X-Taskcup-Background'] = '1';
    if (plugin) Object.assign(headers, {'X-Taskcup-Plugin': plugin.installation, 'X-Taskcup-Plugin-Grant': plugin.grant});
    if (options.remoteGrant) headers['X-Taskcup-Plugin-Grant'] = options.remoteGrant;
    const init: RequestInit = {
      method,
      credentials: 'same-origin',
      headers,
      redirect: plugin || options.headers ? 'error' : 'follow',
      signal: options.signal,
      body: multipart || body === undefined ? body : JSON.stringify(body),
    };
    for (let retries = 0; ; retries++) {
      response = await fetch('/api' + path, init);
      const delay = retries < maxRetries ? await retryDelay(method, response) : undefined;
      if (delay === undefined) break;
      await response.body?.cancel();
      await waitForRetry(delay, options.signal);
    }
  } catch {
    throw new RequestError('NETWORK', 0);
  }
  const signingOut = path === '/auth/logout' && method === 'POST';
  if (response.status === 204) {
    if (!plugin && signingOut && sessionRevision===deviceSessionRevision())
      clearDeviceSession({purgeCommentDrafts: true});
    announceMutation(method, path, plugin);
    return undefined as T;
  }
  if (response.ok && read) {
    try {
      return await read(response);
    } catch {
      throw new RequestError('NETWORK', 0);
    }
  }
  const data: unknown = await response.json().catch(() => undefined);
  if (response.ok) announceMutation(method, path, plugin);
  if (!response.ok) {
    const error = errorSchema.safeParse(data);
    if (
      !plugin && response.status === 401 &&
      error.success &&
      error.data.error.code === 'UNAUTHENTICATED' &&
      sessionRevision===deviceSessionRevision()
    ) {
      clearDeviceSession({purgeCommentDrafts: signingOut});
      window.dispatchEvent(new Event('taskcup:session-ended'));
    }
    if (!plugin && error.success && error.data.error.code === 'ADMIN_VERIFICATION_REQUIRED' &&
        await administratorVerified(method))
      return request<T>(path, method, body, options, read);
    if (!plugin && response.status === 503 && error.success && error.data.error.code === 'SITE_MAINTENANCE')
      window.dispatchEvent(new Event('taskcup:site-maintenance'));
    throw new RequestError(
      error.success ? error.data.error.code : 'UNKNOWN',
      response.status,
      error.success ? error.data.error.details : undefined,
      error.success ? error.data.error.message : undefined,
      response.headers.get('RateLimit-Reason') ?? undefined,
    );
  }
  return data as T;
}
export const get = <T>(path: string, options?: ReadOptions) => request<T>(path, 'GET', undefined, options);
export const getFile = (path: string) => request(path,'GET',undefined,{},async response=>({
  body:await response.blob(), headers:response.headers,
}));
export function send<T>(
  path: string,
  method: string,
  schema: { parse(value: unknown): unknown },
  input: unknown,
) {
  let body: unknown;
  try {
    body = schema.parse(input);
  } catch {
    throw new RequestError('INVALID_INPUT', 400);
  }
  return request<T>(path, method, body);
}
export const command = <T>(path: string, method = 'POST', body?: unknown, headers?: Record<string, string>,
  signal?: AbortSignal,
) => request<T>(path, method, body, {headers,signal});
export function upload<T>(path: string, file: File) {
  const form = new FormData();
  form.append('file',file);
  return request<T>(path,'POST',form);
}
export function page<T>(path: string, cursor?: string, options?: ReadOptions & {pageSize?: number}) {
  const [requestPath = ''] = path.split('#', 1);
  const [pathname, ...queryParts] = requestPath.split('?');
  const query = new URLSearchParams(queryParts.join('?'));
  query.set('limit', String(options?.pageSize ?? 50));
  if (cursor) query.set('cursor', cursor);
  else query.delete('cursor');
  return get<Page<T>>(pathname + '?' + query, options);
}

export function pluginRequest(installation:string,grant:string,path:string,method:string,body?:unknown) {
  return request<unknown>(path,method,body,{plugin:{installation,grant}});
}

export async function pluginRemoteTicket(installation:string,grant:string,operation:string) {
  return pluginRemoteTicketSchema.parse(await request('/plugins/remote/'+installation,'POST',{operation},
    {background:true,remoteGrant:grant}));
}
