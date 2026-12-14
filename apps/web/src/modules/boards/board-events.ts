import {useEffect, useRef} from 'react';
import {subscribeProject, useProjectEvents} from '../../realtime';
import type { Board, DeliveredEvent } from '@taskcup/shared';

export type BoardEventEffect = 'settings' | 'reload' | 'sprint' | 'overview' | null;

export function boardEventEffect(event: DeliveredEvent, boardId: string | undefined, sharedSprints = false): BoardEventEffect {
  if (event.type === 'board.changed' || event.type === 'board.deleted') return 'settings';
  if (event.type === 'project.member.changed' || event.type === 'workflow.published' || event.type === 'issue-config.project.changed' ||
      event.type === 'permissions.changed' || event.type === 'policies.classification.changed' ||
      event.type === 'customfields.definition.changed' || event.type === 'customfields.context.changed') return 'reload';
  if (event.type === 'releases.changed')
    return event.payload.operation === 'approvers' || event.payload.operation === 'approval' ? null : 'reload';
  if (event.type === 'releases.assignments.changed') return 'reload';
  if (event.type === 'sprint.changed' || event.type === 'sprint.deleted')
    return sharedSprints || event.payload.boardId === boardId ? 'sprint' : null;
  if (event.type === 'issue.created' || event.type === 'issue.updated' || event.type === 'issue.deleted') return 'overview';
  if (event.type === 'customfields.values.changed' || event.type === 'issue.attachment.added' ||
      event.type === 'issue.attachment.deleted') return 'overview';
  return null;
}

export function isBoardFilterCommentEvent(event: DeliveredEvent): event is Extract<DeliveredEvent, {
  type: 'issue.commented' | 'issue.comment.edited' | 'issue.comment.deleted';
}> {
  return event.type === 'issue.commented' || event.type === 'issue.comment.edited' || event.type === 'issue.comment.deleted';
}

export function useBoardProjectEvents(projectId: string | undefined, board: Board | undefined,
  receive: (event: DeliveredEvent) => void, resync?: () => void,
) {
  useProjectEvents(projectId || undefined, receive, resync);
  const latest = useRef({receive, resync});
  useEffect(() => {latest.current = {receive, resync};}, [receive, resync]);
  const mapped = new Set(board?.columns.flatMap(({statusIds}) => statusIds) ?? []);
  const additional = board?.filterId ? [...new Set(board.statuses.flatMap(status =>
    status.projectId && status.projectId !== projectId && mapped.has(status.id) ? [status.projectId] : [],
  ))].sort().join(',') : '';
  useEffect(() => {
    if (!additional) return;
    const subscriptions = additional.split(',').map(id => subscribeProject(id,
      event => latest.current.receive(event), () => latest.current.resync?.()));
    return () => {for (const unsubscribe of subscriptions) unsubscribe();};
  }, [additional]);
}
