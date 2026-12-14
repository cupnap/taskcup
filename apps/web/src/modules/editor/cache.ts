import type { DeliveredEvent } from '@taskcup/shared';
import { RequestError } from '../../client';
import { subscribeProject } from '../../realtime';

type Entry<T> = {value: T; generation: number; listeners: Set<() => void>; stop?: () => void};

// Project-wide values are fetched once per project and refreshed by live events while a view uses them.
export function projectCache<T>({load, fallback, refreshOn, onError, discardWhenUnused}: {
  load: (projectId: string) => Promise<T>;
  fallback: T;
  refreshOn: (event: DeliveredEvent) => boolean;
  onError?: (error: unknown, value: T, denied: boolean) => T;
  discardWhenUnused?: boolean;
}) {
  const entries = new Map<string, Entry<T>>();
  function entry(projectId: string) {
    let current = entries.get(projectId);
    if (!current) {
      current = {value: fallback, generation: 0, listeners: new Set()};
      entries.set(projectId, current);
    }
    return current;
  }
  function publish(current: Entry<T>, value: T) {
    if (current.value === value) return;
    current.value = value;
    for (const listener of current.listeners) listener();
  }
  function refresh(projectId: string) {
    const current = entry(projectId);
    const generation = ++current.generation;
    return load(projectId).then(
      (value) => {
        if (current.generation === generation) publish(current, value);
      },
      (error: unknown) => {
        const denied = !(error instanceof RequestError) || [400, 401, 403, 404].includes(error.status);
        if (current.generation !== generation) return;
        if (onError) publish(current, onError(error, current.value, denied));
        else if (denied) publish(current, fallback);
      },
    );
  }
  return {
    read: (projectId: string) => (projectId ? entries.get(projectId)?.value ?? fallback : fallback),
    refresh,
    set(projectId: string, value: T) {
      if (discardWhenUnused && !entries.get(projectId)?.listeners.size) return;
      const current = entry(projectId);
      current.generation++;
      publish(current, value);
    },
    subscribe(projectId: string, listener: () => void) {
      if (!projectId) return () => undefined;
      const current = entry(projectId);
      current.listeners.add(listener);
      if (current.listeners.size === 1) {
        current.stop = subscribeProject(
          projectId,
          (event) => {
            if (refreshOn(event)) void refresh(projectId);
          },
          () => void refresh(projectId),
        );
        void refresh(projectId);
      }
      return () => {
        if (!current.listeners.delete(listener) || current.listeners.size) return;
        current.stop?.();
        current.stop = undefined;
        // A later editor must fetch settings that could have changed while no view was subscribed.
        if (discardWhenUnused) entries.delete(projectId);
      };
    },
    clear() {
      for (const current of entries.values()) {
        current.generation++;
        publish(current, fallback);
      }
    },
  };
}
