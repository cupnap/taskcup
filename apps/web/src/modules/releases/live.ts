import { useEffect, useRef } from 'react';
import { useProjectEvents } from '../../realtime';

export function useReleaseUpdates(projectId: string, update: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function queue() {
    if (timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      update();
    }, 100);
  }
  useEffect(() => () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  }, [projectId]);
  useProjectEvents(projectId, event => {
    if (event.type === 'releases.changed' || event.type === 'releases.assignments.changed' ||
      event.type === 'issue.created' || event.type === 'issue.updated' ||
      event.type === 'issue.deleted') queue();
  }, queue);
}
