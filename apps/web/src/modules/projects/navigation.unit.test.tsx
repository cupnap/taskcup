import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Action, Project } from '@taskcup/shared';
import {AppRoutes} from '../../routes';
import { ProjectLayout, ProjectPage } from './Detail';
import { useSession } from '../../session';
import { usePages, useResource } from '../../ui/hooks';

vi.mock('../../registry', () => ({
  features: [
    {
      navigation: [
        {
          to: '/roster-tools',
          permission: 'project.members.manage',
          group: 'projects',
          label: 'projects.members',
          icon: 'users',
          order: 1,
        },
      ],
      projectPages: [
        {path: 'issues', label: 'issues.list', permission: 'issue.view', order: 10, element: <i id="mock-list" />},
        {path: 'timeline', label: 'views.calendar', permission: 'issue.view', order: 20, element: <i id="mock-timeline" />,
          available: (project: Project) => !project.archived},
        {path: 'forms', label: 'issues.search', permission: 'issue.create', order: 30, element: <i id="mock-forms" />},
        {path: 'permissions', permission:'permissions.manage', contextPath:'permissions/context',label:'permissions.tab'},
        {
          path: 'settings',
          permission: 'project.settings.view',
          label: 'projects.settingsDetails', settingsNavigation: true, order: 0,
        },
        {
          path: 'settings/text-fields',
          permission: 'editor.manage',
          label: 'editor.textFields', settingsNavigation: true, order: 95,
        },
        {
          path: 'tools',
          permission: 'admin.users.manage',
          label: 'workspace.users',
        },
      ],
    },
  ],
}));
vi.mock('../../session', () => ({ useSession: vi.fn() }));
vi.mock('../../ui/hooks', async (original) => ({
  ...(await original<typeof import('../../ui/hooks')>()),
  usePages: vi.fn(),
  useResource: vi.fn(),
}));

function display(segment: string, global: Action[], project: Action[]) {
  vi.mocked(useSession).mockReturnValue({
    user: { name: 'Администратор', actions: global },
  } as ReturnType<typeof useSession>);
  // The current project is outside the first sidebar page (or visible only for recovery).
  vi.mocked(usePages).mockReturnValue({
    items: [],
    loaded: true,
    hasMore: true,
    busy: false,
    more: vi.fn(),
    error: undefined,
  });
  vi.mocked(useResource).mockReturnValue({
    data: { id: 'warehouse', key: 'WH', name: 'Склад', actions: project },
    refresh: vi.fn(),
  });
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/projects/warehouse/' + segment]}>
      <Routes>
        <Route path="projects/:id" element={<ProjectLayout />}>
          <Route path="settings" element={null} />
          <Route path="settings/text-fields" element={null} />
          <Route path="permissions" element={null} />
          <Route
            path="tools"
            element={
              <ProjectPage permission="admin.users.manage">
                <i id="authorized" />
              </ProjectPage>
            }
          />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => vi.clearAllMocks());

function featurePage(segment: string, archived: boolean, actions: Action[]) {
  const globals: Action[] = [];
  vi.mocked(useSession).mockReturnValue({user: {name: 'Администратор', actions: globals}} as ReturnType<typeof useSession>);
  vi.mocked(usePages).mockReturnValue({items: [], loaded: true, hasMore: false, busy: false, more: vi.fn(), error: undefined});
  vi.mocked(useResource).mockReturnValue({
    data: {id: 'warehouse', key: 'WH', name: 'Склад', actions, archived}, refresh: vi.fn(),
  });
  return renderToStaticMarkup(<MemoryRouter initialEntries={['/projects/warehouse/' + segment]}><AppRoutes /></MemoryRouter>);
}

it('a project feature switch hides its tab and blocks its direct route', () => {
  const visible = featurePage('timeline', false, ['project.view', 'issue.view']);
  const hidden = featurePage('timeline', true, ['project.view', 'issue.view']);
  expect(visible).toContain('href="/projects/warehouse/timeline"');
  expect(visible).toContain('id="mock-timeline"');
  expect(hidden).not.toContain('href="/projects/warehouse/timeline"');
  expect(hidden).not.toContain('id="mock-timeline"');
  expect(hidden).toContain('href="/projects/warehouse/issues"');
});

it('timeline and forms register their project tabs with independent permissions', () => {
  const all = ['project.view', 'issue.view', 'issue.create'] as const;
  const timeline = featurePage('timeline', false, [...all]);
  expect(timeline.indexOf('href="/projects/warehouse/issues"')).toBeLessThan(timeline.indexOf('href="/projects/warehouse/timeline"'));
  expect(timeline.indexOf('href="/projects/warehouse/timeline"')).toBeLessThan(timeline.indexOf('href="/projects/warehouse/forms"'));
  expect(featurePage('forms', false, [...all])).toContain('id="mock-forms"');
  const restricted = featurePage('forms', false, ['project.view', 'issue.view']);
  expect(restricted).not.toContain('href="/projects/warehouse/forms"');
  expect(restricted).not.toContain('id="mock-forms"');
});
it('uses current project grants for sidebar links on direct recovery URLs', () => {
  const granted = display(
    'settings',
    ['project.settings.list'],
    ['project.settings.view', 'project.members.manage'],
  );
  expect(useResource).toHaveBeenCalledWith('/projects/warehouse/settings');
  expect(granted).toContain('href="/roster-tools"');
  const denied = display(
    'settings',
    ['project.settings.list'],
    ['project.settings.view'],
  );
  expect(denied).not.toContain('href="/roster-tools"');
});

it('uses user grants for globally protected project tabs and their direct routes', () => {
  const granted = display('tools', ['admin.users.manage'], ['project.view']);
  expect(granted).toContain('href="/projects/warehouse/tools"');
  expect(granted).toContain('id="authorized"');
  const denied = display('tools', ['account.self'], ['project.view']);
  expect(denied).not.toContain('href="/projects/warehouse/tools"');
  expect(denied).not.toContain('id="authorized"');
});

it('opens a granted extension tab from recovery without requiring project.view', () => {
  const html = display(
    'tools',
    ['project.settings.list', 'admin.users.manage'],
    ['project.settings.view'],
  );
  expect(useResource).toHaveBeenCalledWith('/projects/warehouse/settings');
  expect(html).toContain('id="authorized"');
});

it('loads delegated permission settings using their own grant and project context', () => {
  const html = display('permissions', [], ['permissions.manage']);
  expect(useResource).toHaveBeenCalledWith('/projects/warehouse/permissions/context');
  expect(html).toContain('href="/projects/warehouse/permissions"');
});

it('lists granted project settings in the sidebar and preserves regular project tabs', () => {
  const path = 'href="/projects/warehouse/settings/text-fields"';
  const html = display('settings/text-fields', ['admin.users.manage'], ['project.view', 'project.settings.view', 'editor.manage']);
  const sidebar = html.match(/<nav class="project-settings-nav"[^>]*>(.+?)<\/nav>/)?.[1];
  const tabs = html.match(/<nav class="tabs project-tabs"[^>]*>(.+?)<\/nav>/)?.[1];
  expect(sidebar).toContain(path);
  expect(tabs).not.toContain(path);
  expect(tabs).toContain('href="/projects/warehouse/tools"');
  expect(display('tools', [], ['project.view'])).not.toContain(path);
});
