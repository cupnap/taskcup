import { describe, expect, it } from 'vitest';
import type { BoardIssue, BoardMove } from '@taskcup/shared';
import { applyBoardMove, boardLaneRows } from './board-order';

const issues: BoardIssue[] = [
  {
    id: 'dispatch', key: 'SHIP-41', title: 'Согласовать окно разгрузки с диспетчером'.repeat(4),
    statusId: 'received', typeName: 'История', priorityName: 'Средний', statusCategory: 'todo',
    columnId: 'queue', sprintId: null, storyPoints: 5, rank: '000000290000000000000000',
    labels: ['склад'], assigneeId: 'dispatcher', assigneeName: 'Диспетчер склада',
    epicId: 'delivery', epicName: 'Календарь отгрузок', updatedAt: '2026-11-11T10:00:00Z',
  },
  {
    id: 'scan', key: 'SHIP-42', title: 'Проверить штрихкоды',
    statusId: 'started', typeName: 'Задача', priorityName: 'Высокий', statusCategory: 'in_progress',
    columnId: 'work', sprintId: null, storyPoints: 0, rank: '0000002a0000000000000000',
    labels: [], assigneeId: null, assigneeName: null,
    epicId: 'delivery', epicName: 'Календарь отгрузок', updatedAt: '2026-11-11T10:00:00Z',
  },
  {
    id: 'notify', key: 'SHIP-43', title: 'Подготовить уведомление об изменении маршрута',
    statusId: 'received', typeName: 'Баг', priorityName: 'Низкий', statusCategory: 'todo',
    columnId: 'queue', sprintId: null, storyPoints: null, rank: '0000002b0000000000000000',
    labels: ['доставка'], assigneeId: 'coordinator', assigneeName: 'Координатор доставки',
    epicId: null, epicName: null, updatedAt: '2026-11-11T10:00:00Z',
  },
];

describe('board move projection', () => {
  it('moves selected cards together before a target and preserves the server snapshot for rollback', () => {
    const move: BoardMove = {version: 3, issueIds: ['dispatch', 'notify'], columnId: 'work', beforeId: 'scan'};

    const optimistic = applyBoardMove(issues, move);
    expect(optimistic.map(({id, columnId}) => [id, columnId])).toEqual([
      ['dispatch', 'work'], ['notify', 'work'], ['scan', 'work'],
    ]);
    expect(issues.map(({id, columnId}) => [id, columnId])).toEqual([
      ['dispatch', 'queue'], ['scan', 'work'], ['notify', 'queue'],
    ]);
  });

  it('orders equal ranks from different projects by issue ID when the server returns a move', () => {
    const original = issues[0]!;
    const matched = {...original, id:'addition', key:'INVT-41'};
    expect(applyBoardMove([original], {version:1, issueIds:[matched.id]}, [matched]).map(({id}) => id))
      .toEqual(['addition', original.id]);
  });

  it('uses the authoritative status and the assigned rank when the server accepts the movement', () => {
    const move: BoardMove = {version: 3, issueIds: ['notify'], columnId: 'work', afterId: 'scan'};
    const returned = {...issues[2]!, columnId: 'work', statusId: 'started', statusCategory: 'in_progress' as const,
      rank: '0000002a8000000000000001'};

    expect(applyBoardMove(issues, move, [returned])).toEqual([issues[0], issues[1], returned]);
  });

  it('replaces a neighboring card reranked by the server without showing it twice', () => {
    const neighbor = {...issues[0]!, rank: '0000002a8000000000000000'};
    const moved = {...issues[2]!, rank: '0000002a8000000000000001'};
    const move: BoardMove = {version: 3, issueIds: [moved.id], afterId: neighbor.id};

    expect(applyBoardMove(issues, move, [neighbor, moved])).toEqual([issues[1], neighbor, moved]);
  });
});

it('uses server ordering and distinct lane IDs for duplicate names', () => {
  const headers = [{id: 'second', name: 'Доставка'}, {id: 'first', name: 'Доставка'}];
  const scoped = [
    {...issues[0]!, laneId: 'first'},
    {...issues[1]!, laneId: 'second'},
    {...issues[2]!, laneId: 'not-yet-loaded'},
  ];
  expect(boardLaneRows(headers, scoped).map(lane => [lane.id, lane.items.map(item => item.id)])).toEqual([
    ['second', ['scan']], ['first', ['dispatch']],
  ]);
});
