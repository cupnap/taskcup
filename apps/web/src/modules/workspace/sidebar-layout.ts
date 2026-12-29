import {useSyncExternalStore} from 'react';

export const sidebarWidth = {min: 200, max: 400, initial: 238};
type SidebarLayout = {hidden: boolean; width?: number};

const storageKey = 'taskcup.sidebar';
const clamp = (width: number) => Math.round(Math.min(sidebarWidth.max, Math.max(sidebarWidth.min, width)));

function read(): SidebarLayout {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}') as {hidden?: unknown; width?: unknown} | null;
    return {
      hidden: saved?.hidden === true,
      ...(typeof saved?.width === 'number' && Number.isFinite(saved.width) ? {width: clamp(saved.width)} : {}),
    };
  } catch {
    return {hidden: false};
  }
}

let layout = read();
const listeners = new Set<() => void>();

function update(next: SidebarLayout, persist: boolean) {
  layout = next;
  for (const notify of listeners) notify();
  if (!persist) return;
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    // Storage can be disabled; the layout then lasts until the page reloads.
  }
}

export const setSidebarHidden = (hidden: boolean) => update({...layout, hidden}, true);
export const setSidebarWidth = (width: number, persist: boolean) => update({...layout, width: clamp(width)}, persist);
export const saveSidebarLayout = () => update(layout, true);
export const resetSidebarWidth = () => update({hidden: layout.hidden}, true);

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {listeners.delete(notify);};
}
const snapshot = () => layout;
export const useSidebarLayout = () => useSyncExternalStore(subscribe, snapshot, snapshot);
