import { sharedWorkflowExportSchema, type IssueType, type sharedWorkflowQueuedSchema, type WorkflowScheme } from '@taskcup/shared';
import { get } from '../../client';
import { newId } from '../../ui/id';

export const schemePath = '/admin/workflow-schemes';
export type WorkflowTypeChoice = Pick<IssueType, 'id' | 'name'>;
export type WorkflowResolutionChoice = {id: string; name: string; legacyKey?: string | null};
export type WorkflowEditorChoices = {
  types: WorkflowTypeChoice[];
  resolutions: WorkflowResolutionChoice[];
};
export type WorkflowTypeMoves = Record<string, Record<string, string>>;
export type WorkflowQueued = ReturnType<typeof sharedWorkflowQueuedSchema.parse>;

export function newWorkflowScheme(name: string, statusNames: [string, string, string]): WorkflowScheme {
  const statuses = [
    {id: newId(), name: statusNames[0], category: 'todo' as const, color: '#64748b'},
    {id: newId(), name: statusNames[1], category: 'in_progress' as const, color: '#2563eb'},
    {id: newId(), name: statusNames[2], category: 'done' as const, color: '#14835e'},
  ];
  return {
    statuses,
    workflows: [{
      id: newId(),
      name,
      typeIds: [],
      initialStatusId: statuses[0]!.id,
      statusIds: statuses.map(status => status.id),
      transitions: statuses.map(status => ({from: null, to: status.id, name: status.name})),
    }],
  };
}

export async function downloadWorkflow(path: string, id: string) {
  const data = sharedWorkflowExportSchema.parse(await get<unknown>(path));
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + '\n'], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'workflow-' + id + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
