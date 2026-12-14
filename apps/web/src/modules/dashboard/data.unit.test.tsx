// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Dashboard, DashboardWidgetData } from '@taskcup/shared';
import { get, RequestError } from '../../client';
import { Language } from '../../i18n';
import { subscribeProject } from '../../realtime';
import { dashboardWidgetPath, useDashboardData } from './api';
import { GadgetData } from './GadgetData';

vi.mock('../../client', async load => ({...await load<typeof import('../../client')>(), get: vi.fn()}));
vi.mock('../../realtime', () => ({subscribeProject: vi.fn(() => () => undefined)}));
vi.mock('../../session', () => ({useSession: () => ({user: undefined})}));
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const projectId = '95efdda4-5946-4d62-a20e-f7eb4160d7b3';
const favorite = {id: 'favorite', kind: 'favoriteFilters', column: 0} as const;
const board: Dashboard = {
  id: 'dispatch', name: 'План работы', ownerId: null, version: 1, share: {kind: 'all'}, columns: 1,
  widgets: [favorite], system: false, favorite: false,
};
const listPath = dashboardWidgetPath(board.id, favorite.id);
const countPath = (id: string) => listPath + '/filters/' + id + '/count';

function list(...filters: string[]): DashboardWidgetData {
  return {id: favorite.id, rows: filters.map(id => ({id, name: 'Приёмка ' + id, count: null})), projectIds: []};
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(receive => {resolve = receive;});
  return {promise, resolve};
}

let root: Root;
let host: HTMLDivElement;
let rendered: ReturnType<typeof useDashboardData>;
const denied = vi.fn();

function Probe({dashboard}: {dashboard: Dashboard}) {
  rendered = useDashboardData(dashboard, denied);
  return null;
}

beforeEach(() => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it('loads count requests after queued gadgets and retries just the failed favorite filter', async () => {
  const other = ['arrivals', 'returns', 'dispatches'];
  const gadgets = new Map(other.map(id => [dashboardWidgetPath(board.id, id), deferred<DashboardWidgetData>()]));
  let attempts = 0;
  vi.mocked(get).mockImplementation(async path => {
    if (path === listPath) return list('arrivals', 'returns', 'dispatches');
    const gadget = gadgets.get(path);
    if (gadget) return gadget.promise;
    if (path === countPath('returns') && attempts++ === 0)
      throw new RequestError('DASHBOARD_WIDGET_UNAVAILABLE', 503);
    return {count: path === countPath('dispatches') ? '1000+' : 0, projectIds: []};
  });
  const dashboard: Dashboard = {
    ...board, widgets: [favorite, ...other.map(id => ({id, kind: 'introduction' as const, column: 0}))],
  };
  await act(async () => root.render(<Probe dashboard={dashboard} />));
  const requests = () => vi.mocked(get).mock.calls.map(([path]) => path);
  expect(requests()).toEqual([listPath, ...gadgets.keys()]);
  await act(async () => {
    for (const [path, gadget] of gadgets) gadget.resolve({id: path.split('/').at(-1)!, rows: [], projectIds: []});
  });
  expect(requests()).toEqual([listPath, ...gadgets.keys(), ...other.map(countPath)]);
  const counts = () => rendered.results?.get(favorite.id)?.favoriteCounts;
  expect(Object.fromEntries(counts() ?? [])).toEqual({arrivals: 0, returns: 'failed', dispatches: '1000+'});

  await act(async () => rendered.retry(favorite.id, 'returns'));
  expect(requests()).toEqual([listPath, ...gadgets.keys(), ...other.map(countPath), countPath('returns')]);
  expect(counts()?.get('returns')).toBe(0);
});

it('cancels a pending count on project access change and discards its late response', async () => {
  const pending = deferred<unknown>();
  let lists = 0;
  let signal: AbortSignal | undefined;
  vi.mocked(get).mockImplementation(async (path, options) => {
    if (path === listPath) return ++lists === 1 ? list('arrival', 'private') : list('arrival');
    if (path === countPath('private')) {
      signal = options?.signal;
      return pending.promise;
    }
    return {count: lists, projectIds: [projectId]};
  });
  await act(async () => root.render(<Probe dashboard={board} />));
  expect(vi.mocked(get).mock.calls.map(([path]) => path)).toContain(countPath('private'));
  expect(signal?.aborted).toBe(false);
  const scope = vi.mocked(subscribeProject).mock.calls.find(([id]) => id === projectId);
  expect(scope).toBeDefined();
  await act(async () => scope?.[2]?.());
  expect(signal?.aborted).toBe(true);
  await act(async () => pending.resolve({count: 19, projectIds: [projectId]}));

  const widget = rendered.results?.get(favorite.id);
  expect(widget?.rows.map(row => row.id)).toEqual(['arrival']);
  expect(widget?.favoriteCounts).toEqual(new Map([['arrival', 2]]));
});

it('refreshes only favorite counts whose project receives an issue change', async () => {
  const unrelated = '81afe77a-8efa-4bb2-b072-203d7b167bbb';
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  let arrivals = 0;
  vi.mocked(get).mockImplementation(async path => {
    if (path === listPath) return list('arrivals', 'returns');
    return path === countPath('arrivals')
      ? {count: ++arrivals, projectIds: [projectId]}
      : {count: 19, projectIds: [unrelated]};
  });
  await act(async () => root.render(<Probe dashboard={board} />));
  const scope = vi.mocked(subscribeProject).mock.calls.find(([id]) => id === projectId);
  expect(scope).toBeDefined();
  clock.mockReturnValue(6000);
  await act(async () => scope?.[1]({
    id: 'update', type: 'issue.updated', payload: {projectId, issueId: projectId, fields: ['title']},
  }));
  expect(vi.mocked(get).mock.calls.map(([path]) => path)).toEqual([
    listPath, countPath('arrivals'), countPath('returns'), countPath('arrivals'),
  ]);
  expect(Object.fromEntries(rendered.results?.get(favorite.id)?.favoriteCounts ?? [])).toEqual({arrivals: 2, returns: 19});
});

it('keeps retry for unavailable counts and reports an invalid filter query without retry', async () => {
  vi.mocked(get).mockImplementation(async path => {
    if (path === listPath) return list('arrivals', 'returns', 'deleted', 'offline');
    if (path === countPath('returns')) throw new RequestError('DASHBOARD_WIDGET_UNAVAILABLE', 503);
    if (path === countPath('deleted')) throw new RequestError('TQL_INVALID', 400);
    if (path === countPath('offline')) throw new RequestError('NETWORK', 0);
    return {count: 4, projectIds: []};
  });
  await act(async () => root.render(<Probe dashboard={board} />));
  const view = rendered.results?.get(favorite.id);
  expect(Object.fromEntries(view?.favoriteCounts ?? [])).toEqual({arrivals: 4, returns: 'failed', deleted: 'invalid', offline: 'failed'});

  for (const [language, invalid, retry] of [
    ['ru', 'Запрос фильтра недействителен', 'Повторить подсчёт для фильтра Приёмка '],
    ['en', 'Filter query is invalid', 'Retry count for Приёмка '],
  ] as const) {
    const markup = renderToStaticMarkup(<MemoryRouter><Language value={language}>
      <GadgetData dashboardId={board.id} widget={favorite} rows={view!.rows} heading="" table={false}
        favoriteCounts={view!.favoriteCounts} retryFavoriteCount={() => undefined} />
    </Language></MemoryRouter>);
    const items = new DOMParser().parseFromString(markup, 'text/html').querySelectorAll('li');
    const item = (id: string) => [...items].find(li => li.textContent?.includes('Приёмка ' + id))!;
    expect(item('deleted').textContent).toContain(invalid);
    expect(item('deleted').querySelector('button')).toBeNull();
    for (const id of ['returns', 'offline'])
      expect(item(id).querySelector('button')?.getAttribute('aria-label')).toBe(retry + id);
  }
});
