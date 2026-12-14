import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Board } from '@taskcup/shared';
import { Language } from '../../i18n';
import { BoardSettings } from './BoardSettings';

vi.mock('../../session', () => ({useSession: () => ({user: null})}));
vi.mock('./BoardComposition', () => ({
  BoardAdministratorsField: () => null,
  BoardFilterField: () => null,
  BoardLocationField: () => null,
}));

const board: Board = {
  id: 'board', name: 'Приёмка', kind: 'kanban', projectId: 'project', version: 1, swimlanes: 'none',
  columns: [
    {id: 'incoming', name: 'Очередь склада', statusIds: [], wipLimit: 9, wipMinimum: 2, backlog: false},
    {id: 'review', name: 'Проверка', statusIds: [], wipLimit: null, wipMinimum: null, backlog: false},
  ], statuses: [], unmappedStatuses: [], quickFilters: [],
};

describe('column WIP settings', () => {
  it.each([['ru', 'Минимум WIP', 'Максимум WIP'], ['en', 'Minimum WIP', 'Maximum WIP']] as const)(
    'shows saved and empty bounds in %s', (locale, minimum, maximum) => {
      const html = renderToStaticMarkup(<Language value={locale}>
        <BoardSettings board={board} close={vi.fn()} refresh={vi.fn()} />
      </Language>);
      expect(html.match(new RegExp(minimum, 'g'))).toHaveLength(2);
      expect(html.match(new RegExp(maximum, 'g'))).toHaveLength(2);
      expect(html).toMatch(/type="number"[^>]*value="2"/);
      expect(html).toMatch(/type="number"[^>]*value="9"/);
    },
  );
});

it('offers the old Done visibility setting only on Kanban boards', () => {
  const render = (kind: Board['kind']) => renderToStaticMarkup(<Language value="ru">
    <BoardSettings board={{...board, kind}} close={vi.fn()} refresh={vi.fn()} />
  </Language>);
  expect(render('kanban')).toContain('Скрывать старые завершённые задачи');
  expect(render('scrum')).not.toContain('Скрывать старые завершённые задачи');
});
