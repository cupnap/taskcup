import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { ProjectLayout } from './Detail';
import { ProjectList } from './Projects';
import { Users } from '../identity/Users';
import { useSession } from '../../session';
import { usePages, useResource } from '../../ui/hooks';

vi.mock('../../session', () => ({ useSession: vi.fn() }));
vi.mock('../../ui/hooks', async (original) => ({
  ...(await original<typeof import('../../ui/hooks')>()),
  usePages: vi.fn(),
  useResource: vi.fn(),
}));
function render(element: React.ReactNode) {
  return renderToStaticMarkup(<MemoryRouter>{element}</MemoryRouter>);
}
function grants(actions: string[]) {
  vi.mocked(useSession).mockReturnValue({
    user: { name: 'Участник', actions },
  } as ReturnType<typeof useSession>);
}
function rows(items: unknown[]) {
  vi.mocked(usePages).mockReturnValue({ items, loaded: true } as ReturnType<
    typeof usePages
  >);
}

it('offers project creation only to users with the global creation action', () => {
  rows([]);
  grants([]);
  expect(render(<ProjectList />)).not.toContain('href="/projects/new"');
  grants(['project.create']);
  expect(render(<ProjectList />)).toContain('href="/projects/new"');
});

it('shows invitation state and reissue and revoke controls on the pending account', () => {
  grants(['admin.users.manage']);
  rows([
    {
      id: '1',
      name: 'Автор',
      email: 'elena@example.test',
      status: 'invited',
      active: true,
    },
  ]);
  const html = render(<Users />);
  expect(html).toContain('Приглашён');
  expect(html).toContain('Перевыпустить приглашение');
  expect(html).toContain('Отозвать приглашение');
  expect(html).not.toContain('Ссылка для сброса пароля');
});

it('opens recovery settings and limits tabs to granted project actions', () => {
  grants(['project.settings.list']);
  rows([]);
  vi.mocked(useResource).mockReturnValue({
    data: {
      id: 'p',
      name: 'Управление запасами',
      key: 'WH',
      role: null,
      actions: ['project.settings.view', 'project.members.view'],
    },
    refresh: vi.fn(),
  });
  const html = renderToStaticMarkup(
    <MemoryRouter initialEntries={['/projects/p/settings']}>
      <Routes>
        <Route path="projects/:id" element={<ProjectLayout />}>
          <Route path="settings" element={null} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  expect(useResource).toHaveBeenCalledWith('/projects/p/settings');
  expect(html).toContain('href="/projects/p/settings"');
  expect(html).toContain('href="/projects/p/settings/members"');
  expect(html).not.toContain('href="/projects/p"');
});

it('accepts every catalog action for both navigation links and project pages', () => {
  type Page = NonNullable<
    import('../../feature').WebFeature['projectPages']
  >[number];
  type Action = import('@taskcup/shared').Action;
  expectTypeOf<Page['permission']>().toEqualTypeOf<Action | undefined>();
  expectTypeOf<import('../../feature').NavItem['permission']>().toEqualTypeOf<
    import('../../feature').Permission | undefined
  >();
  expectTypeOf<import('../../feature').Permission>().toEqualTypeOf<Action | readonly [Action, ...Action[]]>();
  expectTypeOf<{to: '/admin/x'; label: 'workspace.users'; order: 1; icon: 'users'; permission: 'audit.view'}>()
    .not.toMatchTypeOf<import('../../feature').NavItem>();
});

it('labels a visible project without a roster role as scheme-based access', () => {
  grants(['project.list']);
  rows([{id:'p', name:'Управление запасами',key:'WH',role:null,actions:['project.view']}]);
  expect(render(<ProjectList/>)).toContain('Доступ по схеме');
});

it('offers catalogue search, type filters and a keyboard-operable favorites button', () => {
  grants(['projects.star']);
  rows([{id:'p',name:'Складское планирование',key:'WH',role:'member',actions:['project.view'],type:'business',starred:true}]);
  const html = render(<ProjectList />);
  expect(html).toContain('Поиск проектов');
  expect(html).toContain('Тип проекта');
  expect(html).toContain('aria-pressed="true"');
  expect(html).toContain('Убрать из избранного');
});
