import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { actions, actionRules, type Action } from '@taskcup/shared';
import { Shell } from './Shell';
import { useSession } from '../../session';
import { usePages, useResource } from '../../ui/hooks';

vi.mock('../../session', () => ({ useSession: vi.fn() }));
vi.mock('../../realtime', async (original) => ({
  ...(await original<typeof import('../../realtime')>()),
  useProjectEvents: vi.fn(),
  useUserEvents: vi.fn(),
}));
vi.mock('../../ui/hooks', async (original) => ({
  ...(await original<typeof import('../../ui/hooks')>()),
  usePages: vi.fn(),
  useResource: vi.fn(),
}));

const sysadmin = actions.filter((action) => actionRules[action].scope === 'global');
function display(global: readonly Action[], path = '/projects') {
  vi.mocked(useSession).mockReturnValue({
    user: { id: 'u', name: 'Пример Администратора', actions: global },
    setUser: vi.fn(), required: false, projectVersion: 0, refreshProjects: vi.fn(),
  } as unknown as ReturnType<typeof useSession>);
  vi.mocked(usePages).mockReturnValue({
    items: [], loaded: true, hasMore: false, busy: false, more: vi.fn(), error: undefined,
  } as unknown as ReturnType<typeof usePages>);
  vi.mocked(useResource).mockReturnValue({ refresh: vi.fn() } as unknown as ReturnType<typeof useResource>);
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <Shell />
    </MemoryRouter>,
  );
}
function administration(html: string) {
  return /<nav class="admin-nav"[^>]*>(.*?)<\/nav>/.exec(html)?.[1] ?? '';
}
function workspace(html: string) {
  return /<nav class="side-nav"[^>]*>(.*?)<\/nav>/.exec(html)?.[1] ?? '';
}
function headings(html: string) {
  return [...html.matchAll(/<p class="nav-heading[^"]*">([^<]+)<\/p>/g)].map((match) => match[1]);
}
function group(html: string, title: string) {
  const sections = [...html.matchAll(/<section[^>]*>(.*?)<\/section>/g)].map((match) => match[1]!);
  return [...(sections.find((section) => section.includes(`>${title}</p>`)) ?? '').matchAll(/href="([^"]+)"/g)]
    .map((match) => match[1]);
}

beforeEach(() => vi.clearAllMocks());
describe('administration menu', () => {
  it('groups every administration screen by responsibility for a system administrator', () => {
    const menu = administration(display(sysadmin));
    expect(headings(menu)).toEqual(['Администрирование', 'Пользователи', 'Безопасность', 'Задачи', 'Проекты', 'Интеграции', 'Система']);
    expect(group(menu, 'Пользователи')).toEqual([
      '/admin/users', '/admin/permissions/directory', '/admin/service-accounts', '/admin/access-requests', '/admin/directory-sync', '/admin/users/policy',
    ]);
    expect(group(menu, 'Безопасность')).toEqual(['/admin/security', '/admin/sso', '/admin/policies', '/admin/api-limits', '/admin/tokens', '/admin/audit',
      '/admin/security-detect', '/admin/security-detect/rules', '/admin/security-detect/retroscans']);
    expect(group(menu, 'Задачи')).toEqual([
      '/admin/attachments', '/admin/custom-fields', '/admin/custom-field-configurations', '/admin/notification-schemes',
      '/admin/custom-field-schemes', '/admin/permissions',
      '/admin/issue-config/types', '/admin/issue-config/priorities', '/admin/issue-config/resolutions',
      '/admin/issue-config/link-types', '/admin/issue-config/type-schemes', '/admin/issue-config/priority-schemes',
      '/admin/issue-hierarchy', '/admin/time-tracking', '/admin/workflow-schemes', '/admin/issue-security-schemes',
      '/admin/screens/screens', '/admin/screens/screen-schemes', '/admin/screens/type-screen-schemes',
    ]);
    expect(group(menu, 'Проекты')).toEqual(['/admin/projects', '/admin/boards/settings', '/admin/projects/categories',
      '/admin/projects/templates', '/admin/projects/trash', '/admin/goals/schedule']);
    expect(group(menu, 'Система')).toEqual([
      '/admin/automation', '/admin/filters', '/admin/filter-subscriptions', '/admin/notification-helper', '/admin/field-helper', '/admin/observability', '/admin/cluster', '/admin/settings', '/admin/localization', '/admin/dashboards/system', '/admin/export', '/admin/import', '/admin/site-export', '/admin/site-export/maintenance',
    ]);
    expect(group(menu, 'Интеграции')).toEqual([
      '/admin/integrations', '/admin/mail', '/admin/push', '/admin/webhooks', '/admin/git', '/admin/devops-retention', '/admin/chat', '/admin/plugins',
      '/admin/oauth', '/admin/mcp', '/admin/ai', '/admin/links/previews', '/integrations/templates', '/api-reference', '/api-reference/graphql',
    ]);
  });

  it('reserves site localization for settings managers', () => {
    expect(group(administration(display(['admin-settings.inspect'])), 'Система')).toEqual(['/admin/settings']);
    expect(group(administration(display(['admin-settings.manage'])), 'Система')).toEqual(['/admin/settings', '/admin/localization']);
  });

  it('shows a delegated users administrator account and request screens', () => {
    const menu = administration(display(['account.self', 'permission-directory.users.admin']));
    expect(group(menu, 'Пользователи')).toEqual(['/admin/users', '/admin/access-requests']);
  });

  it('shows only the groups the user may open', () => {
    const html = display(['project.list', 'webhook.manage']);
    const menu = administration(html);
    expect(headings(menu)).toEqual(['Администрирование', 'Интеграции']);
    expect(group(menu, 'Интеграции')).toEqual([
      '/admin/integrations', '/admin/webhooks', '/integrations/templates', '/api-reference', '/api-reference/graphql',
    ]);
    expect(workspace(html)).not.toContain('href="/api-reference"');
  });

  it('keeps the API reference available to users without administration grants', () => {
    const html = display(['project.list', 'account.self']);
    expect(administration(html)).toBe('');
    expect(workspace(html)).toContain('href="/api-reference"');
    expect(workspace(html)).toContain('Справка API');
  });

  it('offers integration templates to a token owner without webhook administration', () => {
    const html = display(['project.list', 'account.self', 'tokens.self']);
    expect(administration(html)).toBe('');
    expect(workspace(html)).toContain('href="/integrations/templates"');
    const admin = administration(display(['project.list', 'webhook.manage']));
    expect(group(admin, 'Интеграции')).toContain('/integrations/templates');
  });

  it('marks only the most specific administration item as current', () => {
    const menu = administration(display(sysadmin, '/admin/permissions/directory'));
    const current = [...menu.matchAll(/<a [^>]*aria-current="page"[^>]*>/g)].map((match) => match[0]);
    expect(current).toHaveLength(1);
    expect(current[0]).toContain('href="/admin/permissions/directory"');
  });

  it('names the About page in the header', () => {
    expect(display(['account.self'], '/about')).toMatch(/<div class="crumb">.*?<b>О системе<\/b>/);
  });

  it('names the group in administration breadcrumbs', () => {
    const html = display(sysadmin, '/admin/webhooks');
    const crumbs = /<nav class="project-crumbs"[^>]*>(.*?)<\/nav>/.exec(html)?.[1] ?? '';
    expect(crumbs.replace(/<[^>]+>/g, '|').split('|').filter(Boolean)).toEqual(['Администрирование', 'Интеграции', 'Вебхуки']);
  });
});
