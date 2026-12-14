import {canBulkChange, type Action} from '@taskcup/shared';
import {expect, it} from 'vitest';

const selectable = (actions: Action[]) => canBulkChange(action => actions.includes(action));

it('lets an editor select a work item for bulk changes', () => {
  expect(selectable(['issue.view', 'issue.edit'])).toBe(true);
  expect(selectable(['issue.view', 'issue.transition'])).toBe(true);
});

it('keeps a work item unselectable for a reader who can only view, comment or watch it', () => {
  expect(selectable(['issue.view', 'issue.comment', 'board.view'])).toBe(false);
});
