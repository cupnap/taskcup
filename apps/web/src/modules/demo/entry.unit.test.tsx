// @vitest-environment jsdom
import {act} from 'react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {demoInstallUrl} from './copy';

const ordinaryHeading = 'Ordinary installation';
vi.mock('../../routes', () => ({AppRoutes: () => <h1>{ordinaryHeading}</h1>}));
vi.mock('../../session', () => ({SessionProvider: ({children}: {children: React.ReactNode}) => children}));
vi.mock('../admin-settings/presentation', () => ({SitePresentation: ({children}: {children: React.ReactNode}) => children}));
vi.mock('../views/navigation-state', () => ({NavigationStateProvider: ({children}: {children: React.ReactNode}) => children}));
vi.mock('../../pwa/browser', () => ({registerAppWorker: vi.fn(), deviceSessionRevision: vi.fn()}));
vi.mock('../../registry', () => ({features: []}));

async function open(path: string, fetch: typeof globalThis.fetch) {
  vi.stubGlobal('fetch', fetch);
  window.history.replaceState(null, '', path);
  await act(async () => { await import('../../main'); });
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.innerHTML = '<div id="root"></div>';
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.querySelectorAll('meta[name="robots"]').forEach(meta => meta.remove());
  document.documentElement.lang = '';
  document.documentElement.dir = '';
});

it('opens the requested Persian demo without creating an account and submits once on click', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({language: 'fa'}))
    .mockResolvedValueOnce(Response.json({error: {code: 'DEMO_BUSY', message: 'Demo is busy'}}, {status: 503}));
  await open('/?lang=fa', fetch);

  expect(document.querySelector('h1')?.textContent).toBe('دموی Taskcup');
  expect(document.documentElement.dir).toBe('rtl');
  expect(document.querySelector('meta[name="robots"]')?.getAttribute('content')).toContain('noindex');
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([['/api/demo?lang=fa', 'GET']]);
  expect(document.querySelector('select')?.options).toHaveLength(15);

  await act(async () => { document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });

  expect(fetch.mock.calls[1]).toEqual(['/api/demo', expect.objectContaining({
    method: 'POST', headers: expect.objectContaining({'X-Taskcup-Request': '1'}), body: '{"language":"fa"}',
  })]);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('چند دقیقه');
  expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
});

it('opens the ordinary application when demo mode is absent', async () => {
  await open('/', vi.fn().mockResolvedValue(new Response(null, {status: 404})));

  expect(document.querySelector('h1')?.textContent).toBe(ordinaryHeading);
  expect(document.querySelector('meta[name="robots"]')).toBeNull();
  expect(document.querySelector(`a[href="${demoInstallUrl}"]`)).toBeNull();
});

it('waits for demo discovery on a direct board link before starting the session', async () => {
  let resolve!: (response: Response) => void;
  const discovery = new Promise<Response>(accept => { resolve = accept; });
  await open('/boards/652dd79a-06a0-4c3f-a26e-01601e57995f', vi.fn().mockReturnValue(discovery));

  expect(document.querySelector('h1')).toBeNull();
  await act(async () => { resolve(Response.json({language: 'en'})); });

  expect(document.querySelector('h1')?.textContent).toBe(ordinaryHeading);
  expect((await import('../../pwa/browser')).registerAppWorker).not.toHaveBeenCalled();
});
