import { useCallback, useSyncExternalStore } from 'react';
import {
  defaultEditorSettings, type ChecklistTemplate, type EditorField, type EditorRenderer, type EditorSettings,
} from '@taskcup/shared';
import { get, page, RequestError } from '../../client';
import { projectCache } from './cache';
import {useDemoMode} from '../demo/Demo';

export const settingsPath = (projectId: string) => '/projects/' + encodeURIComponent(projectId) + '/editor-settings';
export const templatesPath = (projectId: string) => '/projects/' + encodeURIComponent(projectId) + '/checklist-templates';

async function allTemplates(projectId: string) {
  const items: ChecklistTemplate[] = [];
  let cursor: string | undefined;
  do {
    const next = await page<ChecklistTemplate>(templatesPath(projectId), cursor);
    items.push(...next.items);
    cursor = next.nextCursor ?? undefined;
  } while (cursor);
  return items;
}

const noTemplates: ChecklistTemplate[] = [];
export const editorSettingsCache = projectCache<EditorSettings | RequestError | undefined>({
  load: (projectId) => get<EditorSettings>(settingsPath(projectId)),
  fallback: undefined,
  refreshOn: (event) => event.type === 'editor.settings.changed',
  discardWhenUnused: true,
  onError: (error, previous, denied) => {
    if (!denied && previous && !(previous instanceof RequestError)) return previous;
    return error instanceof RequestError ? error : new RequestError('UNKNOWN', 0);
  },
});
export const checklistTemplatesCache = projectCache<ChecklistTemplate[]>({
  load: allTemplates,
  fallback: noTemplates,
  refreshOn: (event) => event.type === 'editor.templates.changed',
});

export function clearEditorCaches() {
  editorSettingsCache.clear();
  checklistTemplatesCache.clear();
}

function useProjectValue<T>(cache: ReturnType<typeof projectCache<T>>, projectId: string, fallback: T) {
  const subscribe = useCallback((listener: () => void) => cache.subscribe(projectId, listener), [cache, projectId]);
  return useSyncExternalStore(subscribe, () => cache.read(projectId), () => fallback);
}

export function useReadyFieldRenderer(projectId: string, field: EditorField): EditorRenderer | RequestError | undefined {
  const settings = useProjectValue(editorSettingsCache, projectId, undefined);
  return settings instanceof RequestError ? settings : settings?.renderers[field];
}

export function useFieldRenderer(projectId: string, field: EditorField): EditorRenderer {
  const renderer = useReadyFieldRenderer(projectId, field);
  return typeof renderer === 'string' ? renderer : defaultEditorSettings.renderers[field];
}

export function useChecklistTemplates(projectId: string): ChecklistTemplate[] {
  return useProjectValue(checklistTemplatesCache, useDemoMode() ? '' : projectId, noTemplates);
}
