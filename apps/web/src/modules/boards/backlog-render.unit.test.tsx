import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import type { Board, BoardIssue, BoardOverview, Project, Sprint } from '@taskcup/shared';
import { Backlog } from './Backlog';
import { applyBacklogPlacement } from './backlog-operations';

const timestamp = '2027-02-05T10:00:00Z';
const project: Project = {
  id: 'dost',
  name: 'Платформа доставки',
  key: 'DOST',
  actions: ['board.rank', 'issue.edit', 'sprint.manage'],
} as Project;
const board: Board = {
  id: 'warehouse-board', name: 'Доставка', kind: 'scrum', projectId: project.id,
  version: 2, swimlanes: 'none',
  columns: [{id: 'incoming', name: 'Очередь склада', statusIds: ['todo'], wipLimit: null, backlog: true}],
  statuses: [{id: 'todo', name: 'К выполнению', category: 'todo', position: 1, isDefault: true}],
  unmappedStatuses: [],
  quickFilters: [],
};
const current: Sprint = {
  id: 'current', name: 'Спринт 8 — Приёмка', status: 'active', boardId: board.id, projectId: project.id,
  goal: 'Проверить сверку накладных и уведомления диспетчера', startDate: '2027-02-05', endDate: '2027-02-19',
  startedAt: timestamp, completedAt: null, createdAt: timestamp,
};
const planned: Sprint = {
  ...current, id: 'planned', name: 'Спринт 9 — Маршруты', status: 'planned', goal: '',
  startDate: null, endDate: null, startedAt: null,
};
const issue: BoardIssue = {
  id: 'waybills', key: 'DOST-14', title: 'Проверить накладные на складе перед отправкой',
  typeName: 'Задача', priorityName: 'Высокий', statusId: 'todo', statusCategory: 'todo',
  columnId: 'incoming', sprintId: null, storyPoints: 5, rank: '000000010000000000000000',
  labels: ['приёмка'], assigneeId: null, assigneeName: null,
  epicId: 'epic-receiving', epicName: 'Приёмка товара', updatedAt: timestamp,
};
const overview: BoardOverview = {
  activeSprintId: current.id, columns: [],
  backlog: [{sprintId: current.id, count: 0, points: 0}, {sprintId: null, count: 1, points: 5}],
};
function result<T>(items: T[]) {
  return {items, hasMore: false, more: vi.fn(), refresh: vi.fn(), busy: false};
}
vi.mock('../../session', () => ({useSession: () => ({user: null})}));
vi.mock('./api', () => ({
  useBoardVersions: () => result([]),
  useBoardOverview: () => ({}),
  useBoardEpics: () => result([{id: 'epic-receiving', key: 'DOST-1', title: 'Приёмка товара', done: 2, total: 3}]),
  useBoardCards: (_id: string, search: {sprintId?: string}) => result(search.sprintId ? [] : [issue]),
  useBoardSprints: (id: string | undefined, _revision: number, status: string) =>
    result(!id ? [] : [status === 'active' ? current : planned]),
  assignBoardEpic: vi.fn(),
  createSprint: vi.fn(),
  updateSprint: vi.fn(),
  startSprint: vi.fn(),
  completeSprint: vi.fn(),
}));
vi.mock('./BoardMove', () => ({
  useBoardMove: () => ({run: vi.fn(), pending: false, dialog: null, clearError: vi.fn()}),
}));
function display(kind: Board['kind'], actions: Project['actions'], features?: Project['features']) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <Backlog board={{...board, kind}} project={{...project, actions, features}} overview={overview} revision={0} refresh={vi.fn()} />
    </MemoryRouter>,
  );
}

it('shows sprint goals, backlog estimates and epic progress with member controls', () => {
  const html = display('scrum', project.actions);
  expect(html).toContain('Спринт 8 — Приёмка');
  expect(html).toContain('Спринт 9 — Маршруты');
  expect(html).toContain(current.goal);
  expect(html).toContain('Создать спринт');
  expect(html).toContain('Завершить спринт');
  expect(html).toContain('Приёмка товара');
  expect(html).toContain('<progress value="2" max="3"');
  expect(html).toContain('href="/browse/DOST-14"');
  expect(html).toContain('Оценка: 5');
  expect(html).toContain('draggable="true"');
});

it('keeps planning and rank controls out of a viewer’s Kanban backlog', () => {
  const html = display('kanban', ['board.view', 'issue.view']);
  expect(html).toContain('Очередь склада');
  expect(html).toContain('href="/browse/DOST-14"');
  expect(html).not.toContain('Спринт 8 — Приёмка');
  expect(html).not.toContain('Создать спринт');
  expect(html).not.toContain('draggable="true"');
  expect(html).not.toContain('type="checkbox"');
});

it('hides sprint management and estimates when disabled without hiding existing work', () => {
  const html = display('scrum',project.actions,{sprints:false,estimation:false,releases:false});
  expect(html).toContain(current.name);
  expect(html).toContain(issue.title);
  expect(html).not.toContain('Создать спринт');
  expect(html).not.toContain('Оценка: 5');
  expect(html).not.toContain('Релизы');
});

it('moves selected cards as a group and rolls back by discarding the temporary placement', () => {
  const first = {...issue, id: 'first'};
  const second = {...issue, id: 'second'};
  const anchor = {...issue, id: 'anchor', sprintId: current.id};
  const source = {id: null, kind: 'sprint'} as const;
  const target = {id: current.id, kind: 'sprint'} as const;
  const placement = {target, beforeId: anchor.id, items: [first, second]};
  expect(applyBacklogPlacement([first, second], source, placement)).toEqual([]);
  expect(applyBacklogPlacement([anchor], target, placement).map(({id, sprintId}) => [id, sprintId])).toEqual([
    [first.id, current.id], [second.id, current.id], [anchor.id, current.id],
  ]);
  expect(applyBacklogPlacement([first, second], source)).toEqual([first, second]);
  expect(applyBacklogPlacement([anchor], target)).toEqual([anchor]);
});
