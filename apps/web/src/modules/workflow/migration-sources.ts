import type {WorkflowScheme} from '@taskcup/shared';
import type {WorkflowTypeChoice} from './scheme-api';

export function migrationSources(live: WorkflowScheme, draft: WorkflowScheme, types: WorkflowTypeChoice[]) {
  const forType = (scheme: WorkflowScheme, id: string) =>
    scheme.workflows.find((flow) => flow.typeIds.includes(id)) ??
    scheme.workflows.find((flow) => !flow.typeIds.length)!;
  return types.flatMap((type) => {
    const previous = forType(live, type.id);
    const next = forType(draft, type.id);
    const destinations = draft.statuses.filter((status) => next.statusIds.includes(status.id));
    return live.statuses
      .filter((status) => previous.statusIds.includes(status.id) && !next.statusIds.includes(status.id))
      .map((source) => ({ type, source, destinations }));
  });
}
