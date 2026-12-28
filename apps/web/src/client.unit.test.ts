import { afterEach, expect, it, vi } from 'vitest';
import { command, get, page, pluginRequest, send } from './client';
import {rememberDeviceAccount} from './pwa/browser';
import {sessionEndedKey} from './pwa/storage';
import {draftKey,draftWriteGuard} from './ui/editor/drafts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('sends the interface locale with API requests', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({items: []}));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('document', {documentElement: {lang: 'pt-BR'}});
  await get('/query/search');
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Accept-Language')).toBe('pt-BR');
});

it('marks only background reads, including paginated requests, as inactive', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({items: [], nextCursor: null}));
  vi.stubGlobal('fetch', fetch);
  const path = '/admin/mail/queue/status';
  await get(path);
  await get(path, {background: true});
  await page('/projects/QA/mail/handlers/log', 'opaque', {background: true});
  await command('/admin/mail/smtp/test', 'POST', {to: 'test@example.test'});
  expect(fetch.mock.calls.map(([, init]) =>
    new Headers(init?.headers).get('X-Taskcup-Background'))).toEqual([null, '1', '1', null]);
});

it('keeps the profile open after an incorrect current password but closes a revoked session', async () => {
  const target = new EventTarget();
  const ended = vi.fn();
  target.addEventListener('taskcup:session-ended', ended);
  vi.stubGlobal('window', target);
  const reject = (code: string) =>
    Response.json(
      { error: { code, message: 'Sign in failed' } },
      { status: 401 },
    );
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(reject('INVALID_CREDENTIALS'))
      .mockResolvedValueOnce(reject('UNAUTHENTICATED')),
  );
  await expect(command('/profile/password')).rejects.toMatchObject({
    code: 'INVALID_CREDENTIALS',
  });
  expect(ended).toHaveBeenCalledTimes(0);
  await expect(command('/profile', 'PATCH')).rejects.toMatchObject({
    code: 'UNAUTHENTICATED',
  });
  expect(ended).toHaveBeenCalledTimes(1);
});

it('does not close the new account when an old request returns 401 after the account changes', async () => {
  const target = new EventTarget();
  const ended = vi.fn();
  target.addEventListener('taskcup:session-ended',ended);
  vi.stubGlobal('window',target);
  let reply!:(response:Response)=>void;
  const pending = new Promise<Response>(resolve=>{ reply = resolve; });
  vi.stubGlobal('fetch',vi.fn().mockReturnValue(pending));

  rememberDeviceAccount('account-before');
  const old = get('/profile');
  rememberDeviceAccount('account-after');
  reply(Response.json({error:{code:'UNAUTHENTICATED',message:'Sign in required'}},{status:401}));
  await expect(old).rejects.toMatchObject({code:'UNAUTHENTICATED'});
  expect(ended).not.toHaveBeenCalled();
});

it('invalidates and removes comment drafts before broadcasting a successful logout', async () => {
  const account = 'depot-editor';
  const comment = draftKey({user:account,scope:'DEPOT-7',field:'comment'});
  const other = draftKey({user:'another-editor',scope:'DEPOT-7',field:'comment'});
  const saved = new Map([[comment,'Черновик ответа'],[other,'Другой черновик']]);
  const broadcasts: unknown[] = [];
  const area = {
    get length() { return saved.size; },
    key: (index:number) => [...saved.keys()][index] ?? null,
    getItem: (key:string) => saved.get(key) ?? null,
    removeItem: (key:string) => saved.delete(key),
    setItem(key:string, value:string) {
      saved.set(key,value);
      if (key === sessionEndedKey) broadcasts.push([saved.has(comment), canWrite?.()]);
    },
  };
  vi.stubGlobal('localStorage',area);
  vi.stubGlobal('window',Object.assign(new EventTarget(),{localStorage:area}));
  const canWrite = draftWriteGuard(comment);
  rememberDeviceAccount(account);
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(null,{status:204})));

  await command('/auth/logout');

  expect(broadcasts).toEqual([[false,false]]);
  expect(saved.get(other)).toBe('Другой черновик');
});

it('keeps candidate search and opaque cursor together on the next server page', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(Response.json({ items: [], nextCursor: null }));
  vi.stubGlobal('fetch', fetch);
  await page(
    '/projects/candidates?q=' + encodeURIComponent('Семён & Анна'),
    'opaque-+/=',
  );
  const request = new URL(String(fetch.mock.calls[0]![0]), 'http://web.test');
  expect(request.searchParams.get('q')).toBe('Семён & Анна');
  expect(request.searchParams.get('cursor')).toBe('opaque-+/=');
});

it('gives page size and cursor arguments precedence without duplicating pagination parameters', async () => {
  const fetch = vi.fn().mockImplementation(async () => Response.json({items: [], nextCursor: null}));
  vi.stubGlobal('fetch', fetch);
  const path = '/query/search?limit=5&cursor=stale&label=ночь&label=склад&l%69mit=10&cursor=older';

  await page(path, 'opaque-+/=', {pageSize: 15});
  await page(path);

  const [next, first] = fetch.mock.calls.map(([url]) => new URL(String(url), 'http://web.test').searchParams);
  expect(next?.getAll('limit')).toEqual(['15']);
  expect(next?.getAll('cursor')).toEqual(['opaque-+/=']);
  expect(next?.getAll('label')).toEqual(['ночь', 'склад']);
  expect(first?.getAll('limit')).toEqual(['50']);
  expect(first?.getAll('cursor')).toEqual([]);
});

function busy(retryAfter: string) {
  return Response.json(
    { error: { code: 'TQL_BUSY', message: 'Очередь запросов заполнена' } },
    { status: 429, headers: { 'Retry-After': retryAfter } },
  );
}

it('waits for each Retry-After before returning the recovered dashboard count', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
  const fetch = vi.fn()
    .mockResolvedValueOnce(limited('RATE_LIMITED', '2'))
    .mockResolvedValueOnce(busy('Fri, 27 Nov 2026 12:00:05 GMT'))
    .mockResolvedValueOnce(Response.json({ count: 42 }));
  vi.stubGlobal('fetch', fetch);
  const path = '/query/count?' + new URLSearchParams({ q: 'text ~ "проверили"' });
  const result = get(path).catch(error => error);
  await vi.advanceTimersByTimeAsync(1999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2999);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toEqual({ count: 42 });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('/api' + path));
});

it.each(['TQL_BUSY', 'RATE_LIMITED'])('surfaces persistent %s after exactly two retries', async (code) => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockImplementation(() => Promise.resolve(limited(code, '1')));
  vi.stubGlobal('fetch', fetch);
  const result = get('/query/suggestions').catch(error => error);
  await vi.advanceTimersByTimeAsync(3000);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await result).toMatchObject({ status: 429, code });
});

function limited(code: string, retryAfter: string) {
  return Response.json(
    { error: { code, message: 'Слишком много попыток входа' } },
    { status: 429, headers: { 'Retry-After': retryAfter } },
  );
}

it('rejects a rate-limited sign-in at once and never resends the password', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(limited('RATE_LIMITED', '900'));
  vi.stubGlobal('fetch', fetch);
  const schema = { parse: (value: unknown) => value };
  const result = send('/auth/login', 'POST', schema, {
    email: 'анна.смирнова@taskcup.test',
    password: 'Пароль-с-кириллицей 2026',
  }).catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(await result).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_800_000);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('does not retry a busy TQL write either', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(busy('1'));
  vi.stubGlobal('fetch', fetch);
  const result = command('/query/filters', 'POST').catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(await result).toMatchObject({ status: 429, code: 'TQL_BUSY' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('does not retry a GET limited for another reason', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(limited('ANOTHER_LIMIT', '1'));
  vi.stubGlobal('fetch', fetch);
  const result = get('/projects').catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(await result).toMatchObject({ status: 429, code: 'ANOTHER_LIMIT' });
  await vi.advanceTimersByTimeAsync(5000);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(['TQL_BUSY', 'RATE_LIMITED'])('fails a %s GET at once when Retry-After exceeds ten seconds', async (code) => {
  vi.useFakeTimers();
  const fetch = vi.fn()
    .mockResolvedValueOnce(limited(code, '11'))
    .mockResolvedValueOnce(Response.json({ count: 1 }));
  vi.stubGlobal('fetch', fetch);
  const result = get('/query/count').catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(await result).toMatchObject({ status: 429, code });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('retries a rate-limited GET at the ten second ceiling', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn()
    .mockResolvedValueOnce(limited('RATE_LIMITED', '10'))
    .mockResolvedValueOnce(Response.json({ values: ['Новиков'] }));
  vi.stubGlobal('fetch', fetch);
  const result = get('/query/suggestions?field=assignee').catch(error => error);
  await vi.advanceTimersByTimeAsync(9999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toEqual({ values: ['Новиков'] });
});

it.each([undefined, '1.5', 'tomorrow'])('requires a valid Retry-After for RATE_LIMITED (%s)', async (retryAfter) => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(Response.json(
    {error:{code:'RATE_LIMITED',message:'Квота исчерпана'}},
    {status:429,headers:retryAfter ? {'Retry-After':retryAfter} : {}},
  ));
  vi.stubGlobal('fetch',fetch);
  const result = get('/query/count').catch(error=>error);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await result).toMatchObject({status:429,code:'RATE_LIMITED'});
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('sends plugin bridge reads as background activity and keeps host security prompts to the host', async () => {
  const target = new EventTarget();
  const prompts = vi.fn();
  const ended = vi.fn();
  target.addEventListener('taskcup:admin-verification', prompts);
  target.addEventListener('taskcup:session-ended', ended);
  vi.stubGlobal('window', target);
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () => Response.json({key: 'SHIP-1'}))
    .mockImplementationOnce(async () => Response.json({key: 'SHIP-1'}))
    .mockImplementationOnce(async () => Response.json(
      {error: {code: 'ADMIN_VERIFICATION_REQUIRED', message: 'Подтвердите пароль'}}, {status: 403}))
    .mockImplementationOnce(async () => Response.json(
      {error: {code: 'UNAUTHENTICATED', message: 'Требуется вход'}}, {status: 401}));
  vi.stubGlobal('fetch', fetch);
  await pluginRequest('installation', 'grant', '/issues/SHIP-1', 'GET');
  await pluginRequest('installation', 'grant', '/issues/SHIP-1', 'PATCH', {title: 'Сверка актов'});
  await expect(pluginRequest('installation', 'grant', '/admin/audit', 'GET'))
    .rejects.toMatchObject({code: 'ADMIN_VERIFICATION_REQUIRED', status: 403});
  await expect(pluginRequest('installation', 'grant', '/issues/SHIP-1', 'GET'))
    .rejects.toMatchObject({code: 'UNAUTHENTICATED', status: 401});
  const headers = fetch.mock.calls.map(([, init]) => new Headers(init?.headers));
  expect(headers.map(value => value.get('X-Taskcup-Background'))).toEqual(['1', null, '1', '1']);
  expect(headers.map(value => value.get('X-Taskcup-Plugin'))).toEqual(['installation', 'installation', 'installation', 'installation']);
  expect(prompts).not.toHaveBeenCalled();
  expect(ended).not.toHaveBeenCalled();
});

it('fails a change that needs administrator access when no page can ask for it', async () => {
  vi.stubGlobal('window', new EventTarget());
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(
    {error: {code: 'ADMIN_VERIFICATION_REQUIRED', message: 'Verify your password'}}, {status: 403}));
  vi.stubGlobal('fetch', fetch);
  await expect(command('/profile/tokens')).rejects.toMatchObject({code: 'ADMIN_VERIFICATION_REQUIRED', status: 403});
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('announces successful changes, but not reads, failures or plugin calls', async () => {
  const target = new EventTarget();
  const mutated = vi.fn();
  target.addEventListener('taskcup:mutated', event => mutated((event as CustomEvent).detail));
  vi.stubGlobal('window', target);
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) =>
    (url instanceof Request ? url.url : url.toString()).includes('locked') ? Response.json({error:{code:'FORBIDDEN',message:'Denied'}},{status:403})
      : init?.method === 'DELETE' ? new Response(null,{status:204}) : Response.json({})));
  await get('/boards/b1');
  await command('/boards/b1?version=3', 'DELETE');
  await command('/boards/b1', 'PATCH', {name:'Склад'});
  await command('/boards/locked', 'DELETE').catch(() => undefined);
  await pluginRequest('installation','grant','/boards/b2','DELETE');
  expect(mutated.mock.calls.map(([detail]) => detail)).toEqual([
    {method:'DELETE',path:'/boards/b1?version=3'},
    {method:'PATCH',path:'/boards/b1'},
  ]);
});
