import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Action } from '@taskcup/shared';
import { AppRoutes } from '../../routes';
import { useSession } from '../../session';
import { usePages, useResource } from '../../ui/hooks';

vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  Navigate: ({ to }: { to: string }) => <a data-redirect={to} />,
}));
vi.mock('../workspace/Shell', async () => {
  const { Outlet } = await import('react-router-dom');
  return { Shell: ({ children }: { children?: React.ReactNode }) => <>{children ?? <Outlet />}</> };
});
vi.mock('../../realtime', async (original) => ({
  ...(await original<typeof import('../../realtime')>()),
  useProjectEvents: vi.fn(),
}));
vi.mock('../../session', () => ({ useSession: vi.fn() }));
vi.mock('../../ui/hooks', async (original) => ({
  ...(await original<typeof import('../../ui/hooks')>()),
  usePages: vi.fn(),
  useResource: vi.fn(),
}));

const member: Action[] = [
  'project.view', 'issue.view', 'board.view', 'report.view', 'project.settings.view', 'project.members.view', 'vcs.view', 'devops.security',
  'issue.create', 'import.project',
];
const projectAdmin: Action[] = [
  ...member, 'project.update', 'project.members.manage', 'permissions.manage', 'workflow.manage', 'customfields.manage',
  'notification.manage', 'webhook.project.manage', 'mail.manage', 'issue-config.project.manage', 'components.view', 'board.manage',
];
const layoutEndpoints = new Set<string>();

function display(path: string, project: Action[], global: Action[] = ['project.list']) {
  vi.mocked(useSession).mockReturnValue({
    user: { id: 'u', name: 'Пример Администратора', actions: global },
    refreshProjects: vi.fn(),
  } as unknown as ReturnType<typeof useSession>);
  vi.mocked(usePages).mockReturnValue({
    items: [], loaded: true, hasMore: false, busy: false, more: vi.fn(), error: undefined,
  } as unknown as ReturnType<typeof usePages>);
  vi.mocked(useResource).mockImplementation(((endpoint: string | null) =>
    endpoint && layoutEndpoints.has(endpoint)
      ? {
        data: {
          id: 'p', key: 'WH', name: 'Склад и логистика', leadId: 'u', leadName: 'Пример Администратора', description: '',
          archived: false, role: null, actions: project,
        },
        refresh: vi.fn(),
      }
      : { refresh: vi.fn() }) as typeof useResource);
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes />
    </MemoryRouter>,
  );
}
function region(html: string, className: string) {
  return new RegExp(`<nav[^>]*class="${className}"[^>]*>(.*?)</nav>`).exec(html)?.[1] ?? '';
}
function hrefs(html: string) {
  return [...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
}
function anchor(html: string, href: string) {
  return [...html.matchAll(/<a [^>]*>/g)].map((match) => match[0]).find((tag) => tag.includes(`href="${href}"`)) ?? '';
}

beforeEach(() => {
  vi.clearAllMocks();
  layoutEndpoints.clear();
  for (const endpoint of ['/projects/p', '/projects/p/settings', '/projects/p/permissions/context',
    '/projects/p/notification-scheme/context', '/projects/p/mail/handlers/context', '/projects/p/classification/context'])
    layoutEndpoints.add(endpoint);
});

describe('project tab row', () => {
  it('shows work views and one settings tab to a project member', () => {
    const html = display('/projects/p', member);
    const tabs = region(html, 'tabs project-tabs');
    expect(hrefs(tabs)).toEqual([
      '/projects/p', '/projects/p/issues', '/projects/p/boards', '/projects/p/backlog', '/projects/p/timeline', '/projects/p/calendar',
      '/projects/p/reports', '/projects/p/settings',
    ]);
    expect(tabs).toMatch(/aria-expanded="false"[^>]*><span>Ещё<\/span><span class="project-tabs-count">6</);
    expect(tabs).toContain('Настройки');
    expect(region(html, 'project-settings-nav')).toBe('');
  });

  it('offers classification to issue readers without access to permission settings', () => {
    const html = display('/projects/p/settings/permissions', ['issue.view']);
    expect(hrefs(region(html, 'tabs project-tabs'))).toEqual([
      '/projects/p/issues', '/projects/p/timeline', '/projects/p/calendar', '/projects/p/activity', '/projects/p/settings/classification',
    ]);
    expect(hrefs(region(html, 'project-settings-nav'))).not.toContain('/projects/p/settings/permissions');
    expect(html).toContain('У вас недостаточно прав.');
  });

  it('offers read-only project properties to a project reader without management grants', () => {
    const actions: Action[] = ['project.view', 'issue.view'];
    const properties = '/projects/p/settings/properties';
    const html = display(properties, actions);
    expect(hrefs(region(html, 'tabs project-tabs'))).toEqual([
      '/projects/p', '/projects/p/issues', '/projects/p/timeline', '/projects/p/calendar', '/projects/p/releases', '/projects/p/activity', '/projects/p/approvals',
      '/projects/p/settings/classification',
    ]);
    expect(hrefs(region(html, 'project-settings-nav'))).toEqual(['/projects/p/settings/classification',properties]);
    expect(html).toContain('aria-label="Свойства проекта"');
    expect(html).not.toContain('Добавить свойство');
    expect(display('/projects/p/settings/permissions', actions)).toContain('У вас недостаточно прав.');
  });
});

describe('project settings menu', () => {
  it('lists only the sections a member may open and marks the settings tab active', () => {
    const html = display('/projects/p/settings/members', member);
    const menu = region(html, 'project-settings-nav');
    expect(hrefs(menu)).toEqual([
      '/projects/p/settings', '/projects/p/settings/members', '/projects/p/settings/features', '/projects/p/settings/classification',
      '/projects/p/settings/properties',
      '/projects/p/settings/development', '/projects/p/settings/plugins', '/projects/p/settings/import',
    ]);
    expect(menu).toContain('Сведения');
    expect(menu).toContain('Участники и роли');
    expect(anchor(region(html, 'tabs project-tabs'), '/projects/p/settings')).toContain('active');
    expect(anchor(menu, '/projects/p/settings/members')).toContain('active');
    expect(anchor(menu, '/projects/p/settings')).not.toContain('active');
  });

  it('shows project administration sections in category order', () => {
    const menu = region(display('/projects/p/settings/permissions', projectAdmin), 'project-settings-nav');
    expect(hrefs(menu)).toEqual([
      '/projects/p/settings', '/projects/p/settings/members', '/projects/p/settings/shortcuts', '/projects/p/settings/features',
      '/projects/p/settings/permissions',
      '/projects/p/settings/security-levels', '/projects/p/settings/classification', '/projects/p/settings/issue-config',
      '/projects/p/settings/access-requests', '/projects/p/settings/components',
      '/projects/p/settings/workflow', '/projects/p/settings/development-triggers', '/projects/p/settings/boards',
      '/projects/p/settings/custom-fields', '/projects/p/settings/field-scheme',
      '/projects/p/settings/notifications', '/projects/p/settings/webhooks', '/projects/p/settings/mail',
      '/projects/p/settings/mail/templates', '/projects/p/settings/properties',
      '/projects/p/settings/development', '/projects/p/settings/plugins', '/projects/p/settings/import',
    ]);
    for (const label of ['Функции проекта', 'Схемы задач', 'Компоненты', 'Права', 'Уровни безопасности', 'Процессы', 'Триггеры разработки', 'Доски проекта', 'Дополнительные поля', 'Схема полей',
      'Запросы доступа', 'Уведомления', 'Вебхуки', 'Обработчики почты', 'Свойства проекта', 'Разработка', 'Плагины проекта'])
      expect(menu).toContain(label);
  });

  it('opens delegated permission sections through their own context without project.view', () => {
    for (const section of ['permissions', 'security-levels']) {
      const html = display('/projects/p/settings/' + section, ['permissions.manage'], []);
      expect(useResource).toHaveBeenCalledWith('/projects/p/permissions/context');
      expect(useResource).not.toHaveBeenCalledWith('/projects/p');
      expect(hrefs(region(html, 'tabs project-tabs'))).toEqual(['/projects/p/settings/permissions']);
      expect(hrefs(region(html, 'project-settings-nav'))).toEqual([
        '/projects/p/settings/permissions', '/projects/p/settings/security-levels',
      ]);
      expect(html).not.toContain('У вас недостаточно прав.');
    }
  });

  it('keeps the delegated notification scheme section reachable on its existing address', () => {
    const html = display('/projects/p/settings/notifications', ['notification.manage'], []);
    expect(useResource).toHaveBeenCalledWith('/projects/p/notification-scheme/context');
    expect(hrefs(region(html, 'project-settings-nav'))).toEqual(['/projects/p/settings/notifications']);
  });
});

describe('former project addresses', () => {
  it.each([
    ['/projects/p/permissions?scheme=s1#matrix', '/projects/p/settings/permissions?scheme=s1#matrix'],
    ['/projects/p/members', '/projects/p/settings/members'],
    ['/projects/p/custom-fields?typeId=t-1', '/projects/p/settings/custom-fields?typeId=t-1'],
  ])('redirects %s to the settings section', (from, to) => {
    const html = display(from, ['permissions.manage'], []);
    expect(html).toContain(`data-redirect="${to}"`);
    expect(useResource).not.toHaveBeenCalled();
  });
});
