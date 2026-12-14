import {bulkSelectionSchema, bulkTaskInputSchema, type BulkSelection, type BulkSelectionPreview, type BulkTask, type BulkTaskInput} from '@taskcup/shared';
import {command, send} from '../../client';

export const bulkTaskPath = (taskId: string) => '/bulk/tasks/' + encodeURIComponent(taskId);
export const enqueueBulkTask = (input: BulkTaskInput) => send<BulkTask>('/bulk/tasks','POST',bulkTaskInputSchema,input);
export const cancelBulkTask = (id: string) => command<BulkTask>(bulkTaskPath(id) + '/cancel');

export function bulkTaskFinished(task: BulkTask | undefined) {
  return !!task && task.state !== 'queued' && task.state !== 'running';
}

export type BulkPreview = BulkSelectionPreview;
export type BulkPreviewItem = BulkSelectionPreview['items'][number];

export const previewBulkSelection = (selection: BulkSelection) =>
  send<BulkPreview>('/bulk/selection','POST',bulkSelectionSchema,selection);
