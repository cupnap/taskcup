import { renderToStaticMarkup } from 'react-dom/server';
import { Outlet, MemoryRouter, Route, Routes } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { ProjectPage } from '../projects/Detail';
import { features } from '../../registry';
import { useResource } from '../../ui/hooks';

vi.mock('../../session', () => ({ useSession: () => ({ user: { actions: [] } }) }));
vi.mock('../../ui/hooks', async (original) => ({
  ...(await original<typeof import('../../ui/hooks')>()),
  useResource: vi.fn(),
}));
const live = {
  statuses: [
    { id: 's1', name: 'Запрос получен', category: 'todo', color: '#697993' },
    { id: 's2', name: 'Передано в эксплуатацию', category: 'done', color: '#268449' },
  ],
  workflows: [
    {
      id: 'f1',
      name: 'Согласование поставки',
      typeIds: [],
      initialStatusId: 's1',
      statusIds: ['s1', 's2'],
      transitions: [{ from: null, to: 's2', name: 'Принять поставку' }],
    },
  ],
};
function display(manage: boolean, draft = false, shared = false) {
  const tab = features.flatMap((f) => f.projectPages ?? []).find((p) => p.path === 'settings/workflow');
  const edited = { ...live, workflows: [{ ...live.workflows[0], name: 'Черновой процесс' }] };
  vi.mocked(useResource).mockImplementation((path) => ({
    data: path?.endsWith('/workflow') ? { live, draft: draft ? edited : null, version: 2 }
      : path?.endsWith('/scheme') ? {
        mode: 'company-managed', schemeId: shared ? 'central' : null, name: shared ? 'Общий регламент' : null, migrationId: null,
      } : {types: []},
    refresh: vi.fn(),
  }));
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/projects/p/settings/workflow']}>
      <Routes>
        <Route
          path="/projects/:id"
          element={
            <Outlet
              context={{
                base: '/projects/p',
                project: { id: 'p', actions: manage ? ['workflow.manage'] : [] },
              }}
            />
          }
        >
          <Route
            path="settings/workflow"
            element={<ProjectPage permission={tab?.permission}>{tab?.element}</ProjectPage>}
          />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}
it('registers the settings workflow tab with project administration access', () => {
  const tab = features.flatMap((f) => f.projectPages ?? []).find((p) => p.path === 'settings/workflow');
  expect(tab?.permission).toBe('workflow.manage');
  expect(display(false)).not.toContain('Согласование поставки');
});
it('shows the active diagram, statuses and named global transitions in Russian', () => {
  const html = display(true);
  for (const value of [
    'Согласование поставки',
    'Запрос получен',
    'Передано в эксплуатацию',
    'Принять поставку',
    'Из любого статуса',
    'marker-end',
    'Создать черновик',
  ])
    expect(html).toContain(value);
});
it('reopens the saved draft with publication available', () => {
  const html = display(true, true);
  expect(html).toContain('Черновой процесс');
  expect(html).toContain('Опубликовать');
});

it('keeps the common workflow read-only in project settings', () => {
  const html = display(true, false, true);
  expect(html).toContain('Общий регламент');
  expect(html).toContain('Согласование поставки');
  expect(html).not.toContain('Создать черновик');
  expect(html).not.toContain('Сменить схему');
});

it('offers separate legal destinations when two issue types lose the same status', async () => {
  const { migrationSources } = await import('./migration-sources');
  const statuses = [
    { id: 'incoming', name: 'Поступила заявка', category: 'todo' as const, color: '#475569' },
    { id: 'deferred', name: 'Отложено', category: 'todo' as const, color: '#475569' },
    { id: 'review', name: 'Экспертиза', category: 'in_progress' as const, color: '#2563eb' },
  ];
  const base = {
    id: 'common',
    name: 'Заявки',
    typeIds: [],
    initialStatusId: 'incoming',
    statusIds: ['incoming'],
    transitions: [],
  };
  const original = { statuses, workflows: [base] };
  const next = {
    statuses,
    workflows: [
      { ...base, initialStatusId: 'deferred', statusIds: ['deferred'] },
      { ...base, id: 'incidents', typeIds: ['incident'], initialStatusId: 'review', statusIds: ['review'] },
    ],
  };
  const types = ['task', 'incident'].map((id, position) => ({
    id,
    name: id === 'task' ? 'Задача' : 'Инцидент',
    position,
    subtask: false,
    epic: false,
    isDefault: !position,
  }));
  expect(migrationSources(original, next, types)).toEqual([
    { type: types[0], source: statuses[0], destinations: [statuses[1]] },
    { type: types[1], source: statuses[0], destinations: [statuses[2]] },
  ]);
});
