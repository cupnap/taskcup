// @vitest-environment jsdom
import {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {MemoryRouter, useNavigate, type NavigateFunction} from 'react-router-dom';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import type {Action} from '@taskcup/shared';
import {AppRoutes} from '../../routes';
import {useSession} from '../../session';
import {useResource} from '../../ui/hooks';

vi.mock('../../registry', () => ({
  features: [{
    navigation: [{
      to: '/roster-tools', permission: 'project.members.manage', group: 'projects', label: 'projects.members', icon: 'users', order: 1,
    }],
    pages: [{path: 'roster-tools', element: <i id="roster" />}],
    projectPages: [
      {path: 'settings', permission: 'project.settings.view', label: 'projects.settingsDetails', settingsNavigation: true, order: 0,
        element: <i id="settings" />},
      {path: 'permissions', permission: 'permissions.manage', contextPath: 'permissions/context', label: 'permissions.tab',
        element: <i id="permissions" />},
    ],
  }],
}));
vi.mock('../../session', () => ({useSession: vi.fn()}));
vi.mock('../../realtime', async original => ({
  ...(await original<typeof import('../../realtime')>()), useProjectEvents: vi.fn(), useUserEvents: vi.fn(),
}));
vi.mock('../../client', async original => ({
  ...(await original<typeof import('../../client')>()), get: vi.fn(() => new Promise(() => {})), page: vi.fn(() => new Promise(() => {})),
}));
vi.mock('../../ui/hooks', async original => ({
  ...(await original<typeof import('../../ui/hooks')>()), useResource: vi.fn(),
}));
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

let root: Root;
let host: HTMLDivElement;
let navigate: NavigateFunction;
let loaded: boolean;
const rosterLink = () => host.querySelector('.sidebar a[href="/roster-tools"]');

function Navigation() {
  navigate = useNavigate();
  return null;
}
async function open(path: string, actions: Action[]) {
  const refresh = vi.fn();
  const project = {id: 'warehouse', key: 'WH', name: 'Склад', actions};
  vi.mocked(useSession).mockReturnValue({
    user: {id: 'u', name: 'Пример Администратора', actions: ['project.settings.list']}, projectVersion: 0, refreshProjects: vi.fn(),
  } as unknown as ReturnType<typeof useSession>);
  vi.mocked(useResource).mockImplementation(source =>
    ({data: loaded && source?.startsWith('/projects/warehouse') ? project : undefined, refresh}) as ReturnType<typeof useResource>);
  await act(async () => root.render(<MemoryRouter initialEntries={[path]}><Navigation /><AppRoutes /></MemoryRouter>));
}

beforeEach(() => {
  loaded = true;
  HTMLDialogElement.prototype.close = vi.fn();
  vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()}));
  vi.stubGlobal('ResizeObserver', class {observe() {} disconnect() {}});
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('uses current project grants for sidebar links on direct recovery URLs', async () => {
  await open('/projects/warehouse/settings', ['project.settings.view', 'project.members.manage']);
  expect(host.querySelector('#settings')).not.toBeNull();
  expect(rosterLink()).not.toBeNull();
});

it('does not show a sidebar link without the project grant', async () => {
  await open('/projects/warehouse/settings', ['project.settings.view']);
  expect(host.querySelector('#settings')).not.toBeNull();
  expect(rosterLink()).toBeNull();
});

it('keeps one sidebar between project and workspace pages and forgets the project outside it', async () => {
  await open('/projects/warehouse/settings', ['project.settings.view', 'project.members.manage', 'permissions.manage']);
  const sidebar = host.querySelector('.sidebar');
  loaded = false;
  await act(async () => navigate('/projects/warehouse/permissions'));
  expect(host.querySelector('#permissions')).toBeNull();
  expect(rosterLink()).not.toBeNull();
  await act(async () => navigate('/roster-tools'));
  expect(host.querySelector('#roster')).not.toBeNull();
  expect(rosterLink()).toBeNull();
  loaded = true;
  await act(async () => navigate('/projects/warehouse/settings'));
  expect(rosterLink()).not.toBeNull();
  expect(host.querySelector('.sidebar')).toBe(sidebar);
});
