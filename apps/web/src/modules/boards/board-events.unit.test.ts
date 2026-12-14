import { describe, expect, it } from 'vitest';
import type { DeliveredEvent } from '@taskcup/shared';
import { boardEventEffect } from './board-events';

const projectId = '7f1c2a40-0000-4000-8000-000000000001';
const boardId = '7f1c2a40-0000-4000-8000-000000000002';
const event = (type: string, payload: Record<string, unknown>) => ({type, payload: {projectId, ...payload}}) as unknown as DeliveredEvent;

describe('board live events', () => {
  it('reloads columns, cards and settings after a workflow publication moved statuses in bulk', () => {
    expect(boardEventEffect(event('workflow.published', {version: 4}), boardId)).toBe('reload');
  });
  it('keeps the narrower refresh for board, sprint and issue events', () => {
    expect(boardEventEffect(event('board.changed', {boardId}), boardId)).toBe('settings');
    expect(boardEventEffect(event('project.member.changed', {userId: boardId}), boardId)).toBe('reload');
    expect(boardEventEffect(event('sprint.changed', {boardId, sprintId: boardId}), boardId)).toBe('sprint');
    expect(boardEventEffect(event('sprint.changed', {boardId: projectId, sprintId: boardId}), boardId)).toBeNull();
    for (const type of ['issue.created', 'issue.updated', 'issue.deleted'])
      expect(boardEventEffect(event(type, {issueId: boardId}), boardId)).toBe('overview');
    expect(boardEventEffect(event('issue.commented', {issueId: boardId}), boardId)).toBeNull();
  });
});

it('refreshes visible backlog, board and report data after a custom field mutation', () => {
  expect(boardEventEffect(event('customfields.values.changed', {issueId: boardId, fieldIds: [boardId]}), boardId)).toBe('overview');
});

it('reloads cards and version progress when a release changes membership', () => {
  expect(boardEventEffect(event('releases.changed', {versionId: boardId, operation: 'kanbanRelease'}), boardId)).toBe('reload');
  expect(boardEventEffect(event('releases.assignments.changed', {versionId: null}), boardId)).toBe('reload');
  expect(boardEventEffect(event('releases.changed', {versionId: boardId, operation: 'approval'}), boardId)).toBeNull();
});
