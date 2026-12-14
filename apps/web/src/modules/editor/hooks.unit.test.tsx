import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChecklistTemplate, DeliveredEvent, EditorSettings, Page } from '@taskcup/shared';
import { get, page, RequestError } from '../../client';
import { subscribeProject } from '../../realtime';
import {
  checklistTemplatesCache, editorSettingsCache, useChecklistTemplates, useFieldRenderer, useReadyFieldRenderer,
} from './api';

vi.mock('../../client', async (load) => ({...await load<typeof import('../../client')>(), get: vi.fn(), page: vi.fn()}));
vi.mock('../../realtime', () => ({subscribeProject: vi.fn()}));

const project = '7c0f7a52-7a43-4a0c-9d3e-0e2cbd2f6e11';
const plain: EditorSettings = {renderers: {description: 'rich', comment: 'plain'}};
type Receive = (event: DeliveredEvent) => void;
let receive: Receive | undefined;
let resync: (() => void) | undefined;
const stop = vi.fn();
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const template = (name: string): ChecklistTemplate => ({
  id: crypto.randomUUID(), projectId: project, name, items: ['Проверить миграции'], createdAt: '2026-11-28T10:00:00.000Z',
  updatedAt: '2026-11-28T10:00:00.000Z',
});

beforeEach(() => {
  vi.mocked(subscribeProject).mockImplementation((_id, onEvent, onResync) => {
    receive = onEvent;
    resync = onResync;
    return stop;
  });
});
afterEach(() => {
  editorSettingsCache.clear();
  checklistTemplatesCache.clear();
  vi.resetAllMocks();
});

describe('field renderer hook', () => {
  it('renders the visual default before the project settings arrive and without a project', () => {
    function Probe({id}: {id: string}) {
      return <span>{[useFieldRenderer(id, 'description'), useFieldRenderer(id, 'comment')].join('/')}</span>;
    }
    expect(renderToStaticMarkup(<Probe id={project}/>)).toBe('<span>rich/rich</span>');
    expect(renderToStaticMarkup(<Probe id=""/>)).toBe('<span>rich/rich</span>');
    expect(get).not.toHaveBeenCalled();
  });

  it('only exposes a confirmed renderer to an editor and reloads after the last view closes', async () => {
    function Probe() {
      const renderer = useReadyFieldRenderer(project, 'comment');
      return <span>{typeof renderer === 'string' ? renderer : null}</span>;
    }
    expect(renderToStaticMarkup(<Probe/>)).toBe('<span></span>');
    vi.mocked(get).mockResolvedValue(plain);
    const unsubscribe = editorSettingsCache.subscribe(project, vi.fn());
    await flush();
    expect(editorSettingsCache.read(project)).toEqual(plain);
    unsubscribe();
    expect(editorSettingsCache.read(project)).toBeUndefined();
  });

  it('loads once per project, reloads on renderer events and resync, and ignores unrelated events', async () => {
    vi.mocked(get).mockResolvedValue(plain);
    const listener = vi.fn();
    const unsubscribe = editorSettingsCache.subscribe(project, listener);
    const second = editorSettingsCache.subscribe(project, vi.fn());
    await flush();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/projects/' + project + '/editor-settings');
    expect(editorSettingsCache.read(project)).toEqual(plain);
    expect(listener).toHaveBeenCalledTimes(1);

    receive!({id: 'e1', type: 'issue.updated', payload: {projectId: project, issueId: project, fields: ['title']}});
    await flush();
    expect(get).toHaveBeenCalledTimes(1);
    vi.mocked(get).mockResolvedValue({renderers: {description: 'plain', comment: 'plain'}});
    receive!({id: 'e2', type: 'editor.settings.changed', payload: {projectId: project, fields: ['description']}});
    await flush();
    expect(editorSettingsCache.read(project)).toEqual({renderers: {description: 'plain', comment: 'plain'}});
    resync!();
    await flush();
    expect(get).toHaveBeenCalledTimes(3);

    unsubscribe();
    expect(stop).not.toHaveBeenCalled();
    second();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('reports lost access and keeps the confirmed value through a network failure', async () => {
    vi.mocked(get).mockResolvedValueOnce(plain);
    const unsubscribe = editorSettingsCache.subscribe(project, vi.fn());
    await flush();
    vi.mocked(get).mockRejectedValueOnce(new RequestError('NETWORK', 0));
    resync!();
    await flush();
    expect(editorSettingsCache.read(project)).toEqual(plain);
    vi.mocked(get).mockRejectedValueOnce(new RequestError('NOT_FOUND', 404));
    resync!();
    await flush();
    expect(editorSettingsCache.read(project)).toMatchObject({code: 'NOT_FOUND', status: 404});
    unsubscribe();
  });

  it('reports an initial network error and uses the confirmed value after retry', async () => {
    vi.mocked(get).mockRejectedValueOnce(new RequestError('NETWORK', 0)).mockResolvedValueOnce(plain);
    const unsubscribe = editorSettingsCache.subscribe(project, vi.fn());
    await flush();
    expect(editorSettingsCache.read(project)).toMatchObject({code: 'NETWORK'});
    await editorSettingsCache.refresh(project);
    expect(editorSettingsCache.read(project)).toEqual(plain);
    unsubscribe();
  });

  it('ignores a slow response that an explicit save already replaced', async () => {
    let answer: (value: EditorSettings) => void = () => undefined;
    vi.mocked(get).mockReturnValueOnce(new Promise((resolve) => {answer = resolve;}));
    const unsubscribe = editorSettingsCache.subscribe(project, vi.fn());
    editorSettingsCache.set(project, plain);
    answer({renderers: {description: 'rich', comment: 'rich'}});
    await flush();
    expect(editorSettingsCache.read(project)).toEqual(plain);
    unsubscribe();
  });
});

describe('checklist templates hook', () => {
  it('collects every page of templates and refreshes on template events only', async () => {
    const first = [template('Аудит доступа'), template('Бэкап базы')];
    const last = [template('Выкладка')];
    vi.mocked(page).mockImplementation(async (_path, cursor) =>
      (cursor ? {items: last, nextCursor: null} : {items: first, nextCursor: 'next.cursor'}) as Page<never>);
    const unsubscribe = checklistTemplatesCache.subscribe(project, vi.fn());
    await flush();
    expect(checklistTemplatesCache.read(project).map((item) => item.name)).toEqual(['Аудит доступа', 'Бэкап базы', 'Выкладка']);
    expect(page).toHaveBeenCalledWith('/projects/' + project + '/checklist-templates', 'next.cursor');
    receive!({id: 'e3', type: 'editor.settings.changed', payload: {projectId: project, fields: ['comment']}});
    await flush();
    expect(page).toHaveBeenCalledTimes(2);
    vi.mocked(page).mockRejectedValue(new RequestError('FORBIDDEN', 403));
    receive!({id: 'e4', type: 'editor.templates.changed', payload: {projectId: project, templateId: first[0]!.id}});
    await flush();
    expect(checklistTemplatesCache.read(project)).toEqual([]);
    unsubscribe();
  });

  it('renders an empty list until templates load', () => {
    function Probe() {
      return <span>{useChecklistTemplates(project).map((item) => item.name).join(', ')}</span>;
    }
    expect(renderToStaticMarkup(<Probe/>)).toBe('<span></span>');
  });
});
