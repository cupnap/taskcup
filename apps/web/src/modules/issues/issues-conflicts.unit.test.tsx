// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Issue, IssueActivityItem, IssueComment, IssuePatch, Project, RichDocument } from '@taskcup/shared';
import { command, RequestError, send } from '../../client';
import { editorSettingsCache } from '../editor/api';
import { draftKey, readDraft } from '../../ui/editor';
import { writeDraft } from '../../ui/editor/drafts';
import { usePages, useResource } from '../../ui/hooks';
import { IssueActivity } from './Activity';
import {CommentReactions} from './CommentControls';
import { IssueDescription } from './Fields';
import { CreateIssueFields } from './Toolbar';

const linked = vi.hoisted(() => ({refresh: () => {}}));
const renderer = vi.hoisted(() => ({current: 'rich' as 'rich' | 'plain' | RequestError | undefined}));
vi.mock('../editor/api', () => ({
  editorSettingsCache: {refresh: vi.fn()},
  useFieldRenderer: () => typeof renderer.current === 'string' ? renderer.current : 'rich',
  useReadyFieldRenderer: () => renderer.current,
  useChecklistTemplates: () => [],
}));
vi.mock('../../session', () => ({useSession: () => ({projectVersion: 0, user: {id: 'maya', name: 'Упомянутый Пользователь'}})}));
vi.mock('../../realtime', () => ({useProjectEvents: () => {}}));
vi.mock('../../client', async (original) => ({
  ...(await original<typeof import('../../client')>()),
  send: vi.fn(),
  command: vi.fn(),
}));
vi.mock('../../ui/hooks', async (original) => ({
  ...(await original<typeof import('../../ui/hooks')>()),
  usePages: vi.fn(),
  useResource: vi.fn(() => linked),
}));

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const rect = () => ({x: 0, y: 0, top: 0, left: 0, bottom: 16, right: 0, width: 0, height: 16, toJSON: () => ({})}) as DOMRect;
Range.prototype.getClientRects = () => [rect()] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = rect;
document.elementFromPoint = () => null;
Element.prototype.scrollIntoView = () => {};

const doc = (text: string): RichDocument => ({type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text}]}]});
const author = {id: 'maya', name: 'Упомянутый Пользователь'};
const timestamp = '2026-11-29T08:00:00Z';
const option = {id: 'default', name: 'Задача', position: 1, isDefault: true};
const theirs = 'Коллега уточнил: ворота № 3, приёмка с 09:00 до 11:00, пломбы сверены по акту.';
const mine = 'Мой черновик: перенести приёмку фуры А 123 ВС 77 на ворота № 5 из-за ремонта рампы.';
const issue = (descriptionVersion: number, text = theirs): Issue => ({
  id: 'cargo', projectId: 'delivery', key: 'DOST-4', number: 4, title: 'Приёмка фуры из Казани',
  description: text, descriptionDocument: doc(text), descriptionVersion, version: '1767225600.000000',
  type: {...option, epic: false, subtask: false}, status: {...option, category: 'todo', name: 'К выполнению'},
  priority: {...option, name: 'Средний'}, typeId: option.id, statusId: option.id, priorityId: option.id,
  author, authorId: author.id, assignee: null, assigneeId: null, parentId: null, labels: [], dueDate: null,
  createdAt: timestamp, updatedAt: timestamp, resolvedAt: null,
  actions: ['issue.view', 'issue.edit', 'issue.comment', 'comment.edit.own'],
});
const descriptionKey = draftKey({user: 'maya', scope: 'DOST-4', field: 'description'});

let root: Root;
let host: HTMLDivElement;
const loaded = (items: unknown[]) => ({items, busy: false, hasMore: false, loaded: true, more: vi.fn(), error: undefined});
const emptyPage = loaded([]);

async function render(node: React.ReactNode) {
  await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));
}
const buttons = () => [...host.querySelectorAll('button')];
const button = (name: string) => {
  const found = buttons().find((item) => item.textContent === name || item.getAttribute('aria-label') === name);
  if (!found) throw Error('No button ' + name + ' among ' + buttons().map((item) => item.textContent).join(' | '));
  return found;
};
const click = (name: string) => act(async () => {button(name).click();});
const panel = () => host.querySelector('[role="alert"]');
const editorText = () => host.querySelector('.ProseMirror')?.textContent;
async function type(text: string) {
  await act(async () => {
    const {view} = (host.querySelector('.ProseMirror') as HTMLElement & {editor: Editor}).editor;
    view.dispatch(view.state.tr.insertText(text, view.state.doc.content.size - 1));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  renderer.current = 'rich';
  vi.mocked(usePages).mockImplementation(() => emptyPage);
  vi.mocked(useResource).mockImplementation(() => linked);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('description edits based on an older version', () => {
  const save = vi.fn<(patch: IssuePatch) => Promise<void>>();
  const refresh = vi.fn();
  const card = (current: Issue) => render(<IssueDescription issue={current} save={save} refresh={refresh} />);

  beforeEach(() => {
    save.mockReset().mockResolvedValue();
  });

  it('shows the description immediately and waits for settings only after an edit request', async () => {
    renderer.current = undefined;
    await card(issue(2));
    expect(host.querySelector('.issue-description-view')?.textContent).toBe(theirs);
    expect(host.querySelector('.issue-description [role="status"]')).toBeNull();
    await click('Изменить поле «Описание»');
    expect(host.querySelector('.issue-description [role="status"]')?.textContent).toBe('Загрузка редактора…');
    expect(host.querySelector('.issue-description-view')?.textContent).toBe(theirs);
    expect(host.querySelector('.issue-description :is(textarea,[contenteditable="true"])')).toBeNull();

    renderer.current = 'plain';
    await card(issue(2));
    expect(host.querySelector('textarea')?.value).toBe(theirs);
  });

  it.each([401, 403, 404, 429, 500, 0])('keeps the description visible when settings fail with %s', async status => {
    renderer.current = new RequestError(status === 403 ? 'FORBIDDEN' : 'UNKNOWN', status);
    await card(issue(2));
    expect(host.querySelector('.issue-description-view')?.textContent).toBe(theirs);
    expect(panel()).toBeNull();
    await click('Изменить поле «Описание»');
    expect(host.querySelector('.issue-description-view')?.textContent).toBe(theirs);
    expect(panel()).not.toBeNull();
    await click('Повторить загрузку редактора');
    expect(editorSettingsCache.refresh).toHaveBeenCalledWith('delivery');
    await click('Отмена');
    await card({...issue(2), actions: ['issue.view']});
    expect(host.querySelector('.issue-description-view')?.textContent).toBe(theirs);
    expect(host.querySelector('.issue-description button')).toBeNull();
    expect(panel()).toBeNull();
  });

  it('keeps the active description renderer when settings change during an edit', async () => {
    await card(issue(2));
    await click('Изменить поле «Описание»');
    await type(' Добавлено мной.');
    renderer.current = 'plain';
    await card(issue(3, 'Склад подтвердил окно приёмки.'));
    expect(editorText()).toBe(theirs + ' Добавлено мной.');
    await click('Сохранить');
    await click('Взять текущую');
    expect(editorText()).toBe('Склад подтвердил окно приёмки.');
    await type(' Номер ворот уточняется.');
    await click('Сохранить');
    expect(save).toHaveBeenCalledExactlyOnceWith({
      description: doc('Склад подтвердил окно приёмки. Номер ворот уточняется.'), descriptionVersion: 3,
    });
    await click('Изменить поле «Описание»');
    expect(host.querySelector('textarea')?.value).toBe('Склад подтвердил окно приёмки.');
  });

  it('a draft made on version 1 shows the conflict panel on a version 2 issue instead of saving', async () => {
    writeDraft(descriptionKey, {doc: doc(mine)}, 1);
    await card(issue(2));
    await click('Изменить поле «Описание»');
    await click('Восстановить');
    expect(panel()?.textContent).toContain('Текст изменился, пока вы редактировали');
    expect(editorText()).toBe(mine);
    expect(document.activeElement).toBe(button('Сравнить'));
    await click('Сохранить');
    expect(save).not.toHaveBeenCalled();
    await click('Сравнить');
    const compare = host.querySelector('.rt-conflict-compare');
    expect(compare?.textContent).toContain(theirs);
    expect(compare?.textContent).toContain(mine);
    expect(compare?.querySelectorAll('.rt-view')).toHaveLength(2);
    expect(compare?.querySelector('[contenteditable="true"]')).toBeNull();
  });

  it('saving my version overwrites knowingly with the current server version', async () => {
    writeDraft(descriptionKey, {doc: doc(mine)}, 1);
    await card(issue(2));
    await click('Изменить поле «Описание»');
    await click('Восстановить');
    await click('Сохранить мою версию');
    expect(save).toHaveBeenCalledExactlyOnceWith({description: doc(mine), descriptionVersion: 2});
    expect(readDraft(descriptionKey)).toBeUndefined();
  });

  it('taking the current version drops the draft and puts the saved text into the editor', async () => {
    writeDraft(descriptionKey, {doc: doc(mine)}, 1);
    await card(issue(2));
    await click('Изменить поле «Описание»');
    await click('Восстановить');
    await click('Взять текущую');
    expect(panel()).toBeNull();
    expect(readDraft(descriptionKey)).toBeUndefined();
    expect(editorText()).toBe(theirs);
    await click('Сохранить');
    expect(save).not.toHaveBeenCalled();
    expect(host.querySelector('.ProseMirror')).toBeNull();
  });

  it('a 409 keeps the typed text, rereads the issue and saves my version against the reread version', async () => {
    save.mockRejectedValueOnce(new RequestError('CONFLICT', 409));
    await card(issue(1));
    await click('Изменить поле «Описание»');
    await type(' Добавлено мной.');
    await click('Сохранить');
    expect(panel()?.textContent).toContain('Текст изменился, пока вы редактировали');
    expect(editorText()).toBe(theirs + ' Добавлено мной.');
    expect(refresh).toHaveBeenCalled();
    const reread = 'Версия коллеги после перечитывания задачи.';
    await card(issue(3, reread));
    await click('Сравнить');
    expect(host.querySelector('.rt-conflict-compare')?.textContent).toContain(reread);
    await click('Сохранить мою версию');
    expect(save).toHaveBeenLastCalledWith({description: doc(theirs + ' Добавлено мной.'), descriptionVersion: 3});
    expect(host.querySelector('.ProseMirror')).toBeNull();
  });

  it('a second conflict while overwriting keeps my text and the draft for the next attempt', async () => {
    writeDraft(descriptionKey, {doc: doc(mine)}, 1);
    await card(issue(2));
    await click('Изменить поле «Описание»');
    await click('Восстановить');
    save.mockRejectedValueOnce(new RequestError('CONFLICT', 409));
    await click('Сохранить мою версию');
    expect(save).toHaveBeenCalledExactlyOnceWith({description: doc(mine), descriptionVersion: 2});
    expect(panel()?.textContent).toContain('Текст изменился, пока вы редактировали');
    expect(editorText()).toBe(mine);
    expect(host.querySelector('.notice')).toBeNull();
    await act(async () => root.unmount());
    expect(readDraft(descriptionKey)).toMatchObject({doc: doc(mine), baseVersion: 2});
    root = createRoot(host);
  });

  it('a version saved elsewhere while the editor is open blocks the save without a request', async () => {
    await card(issue(1));
    await click('Изменить поле «Описание»');
    await type(' Добавлено мной.');
    await card(issue(2, 'Сохранено из другой вкладки.'));
    await click('Сохранить');
    expect(save).not.toHaveBeenCalled();
    expect(panel()?.textContent).toContain('Текст изменился, пока вы редактировали');
    expect(editorText()).toBe(theirs + ' Добавлено мной.');
  });

  it('a first format draft has no known base and must be reconciled even on the same version', async () => {
    localStorage.setItem(descriptionKey, JSON.stringify({v: 1, savedAt: timestamp, doc: doc(mine)}));
    await card(issue(1));
    await click('Изменить поле «Описание»');
    await click('Восстановить');
    expect(panel()?.textContent).toContain('Текст изменился, пока вы редактировали');
    await click('Сохранить');
    expect(save).not.toHaveBeenCalled();
  });

  it('a draft on the current version restores and saves normally', async () => {
    writeDraft(descriptionKey, {doc: doc(mine)}, 2);
    await card(issue(2));
    await click('Изменить поле «Описание»');
    await click('Восстановить');
    expect(panel()).toBeNull();
    await click('Сохранить');
    expect(save).toHaveBeenCalledExactlyOnceWith({description: doc(mine), descriptionVersion: 2});
  });

  it('Escape in the panel keeps the text and the editor open', async () => {
    writeDraft(descriptionKey, {doc: doc(mine)}, 1);
    await card(issue(2));
    await click('Изменить поле «Описание»');
    await click('Восстановить');
    await act(async () => {
      button('Сравнить').dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
    });
    expect(editorText()).toBe(mine);
    expect(panel()).not.toBeNull();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('the plain text renderer reconciles a stale draft the same way', async () => {
    renderer.current = 'plain';
    writeDraft(descriptionKey, {text: mine}, 1);
    await card(issue(2));
    await click('Изменить поле «Описание»');
    await click('Восстановить');
    expect(host.querySelector('textarea')?.value).toBe(mine);
    await click('Сравнить');
    expect([...host.querySelectorAll('.rt-conflict-compare .rt-plain')].map((node) => node.textContent)).toEqual([theirs, mine]);
    await click('Сохранить');
    expect(save).not.toHaveBeenCalled();
    await click('Сохранить мою версию');
    expect(save).toHaveBeenCalledExactlyOnceWith({description: mine, descriptionVersion: 2});
  });

  it('saving an unchanged description closes the editor without a request', async () => {
    await card(issue(2));
    await click('Изменить поле «Описание»');
    await click('Сохранить');
    expect(save).not.toHaveBeenCalled();
    expect(host.querySelector('.ProseMirror')).toBeNull();
  });
});

describe('comment edits based on an older version', () => {
  const commentKey = draftKey({user: 'maya', scope: 'DOST-4', field: 'comment:note'});
  const comment = (version: number, text = theirs): IssueComment => ({
    id: 'note', issueId: 'cargo', authorId: author.id, author, body: text, bodyDocument: doc(text), version,
    createdAt: timestamp, editedAt: version > 1 ? timestamp : null,
    visibility: {type:'public'}, pinned: false, reactions: [],
  });
  const refresh = vi.fn();
  async function activity(current: IssueComment) {
    const page = loaded([{id: current.id, createdAt: timestamp, kind: 'comment', comment: current} satisfies IssueActivityItem]);
    vi.mocked(usePages).mockImplementation((path) => path?.includes('/activity?') ? page : emptyPage);
    await render(<IssueActivity issue={issue(1)} version={0} refresh={refresh} />);
  }

  beforeEach(() => {
    vi.mocked(send).mockReset().mockResolvedValue(comment(3));
  });

  it('a comment draft made on an older version opens the conflict panel and saves only on request', async () => {
    writeDraft(commentKey, {doc: doc(mine)}, 1);
    await activity(comment(2));
    await click('Изменить');
    await click('Восстановить');
    expect(panel()?.textContent).toContain('Текст изменился, пока вы редактировали');
    await click('Сохранить');
    expect(send).not.toHaveBeenCalled();
    await click('Сохранить мою версию');
    expect(send).toHaveBeenCalledExactlyOnceWith('/issues/DOST-4/comments/note', 'PATCH', expect.anything(), {body: doc(mine), version: 2});
  });

  it('a 409 on a comment keeps the text and reloads the comments', async () => {
    vi.mocked(send).mockRejectedValueOnce(new RequestError('CONFLICT', 409));
    await activity(comment(1));
    await click('Изменить');
    await type(' Уточнение.');
    await click('Сохранить');
    expect(panel()?.textContent).toContain('Текст изменился, пока вы редактировали');
    expect(editorText()).toBe(theirs + ' Уточнение.');
    expect(refresh).toHaveBeenCalled();
    await activity(comment(2, 'Правка из другой вкладки.'));
    await click('Взять текущую');
    expect(editorText()).toBe('Правка из другой вкладки.');
    expect(readDraft(commentKey)).toBeUndefined();
  });

  it('saving an unchanged comment closes the editor without a request', async () => {
    await activity(comment(2));
    await click('Изменить');
    await click('Сохранить');
    expect(send).not.toHaveBeenCalled();
    expect(host.querySelector('.ProseMirror')).toBeNull();
  });
});


describe('comment compose and order', () => {
  const newKey = draftKey({user:'maya',scope:'DOST-4',field:'comment'});
  const show = () => render(<IssueActivity issue={issue(1)} version={0} refresh={vi.fn()} />);
  const audience = () => host.querySelector<HTMLSelectElement>('select[aria-label="Видимость комментария"]');

  beforeEach(() => {
    vi.mocked(useResource).mockImplementation(path => path?.endsWith('/visibility-options')
      ? {...linked,data:[{visibility:{type:'public'}},{visibility:{type:'internal'}}]} : linked);
    vi.mocked(send).mockReset().mockResolvedValue({});
  });

  it('keeps a stored comment through an early open and submit shortcut while settings load', async () => {
    renderer.current = undefined;
    writeDraft(newKey, {doc: doc(mine), commentVisibility: {type: 'internal'}});
    await show();
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Загрузка редактора…');
    await act(async () => {
      button('Отмена').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', ctrlKey: true, bubbles: true}));
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(send).not.toHaveBeenCalled();
    expect(readDraft(newKey)).toMatchObject({doc: doc(mine), commentVisibility: {type: 'internal'}});
    await click('Отмена');
    await click('Добавьте комментарий…');
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Загрузка редактора…');
    expect(readDraft(newKey)).toMatchObject({doc: doc(mine)});
    renderer.current = 'rich';
    await show();
    await click('Восстановить');
    expect(editorText()).toBe(mine);
    await click('Отправить');
    expect(send).toHaveBeenCalledExactlyOnceWith('/issues/DOST-4/comments', 'POST', expect.anything(), {
      body: doc(mine), captcha: undefined, visibility: {type: 'internal'},
    });
  });

  it('a quick reply opens and focuses the composer without posting', async () => {
    await show();
    await click('Выглядит хорошо');
    expect(editorText()).toBe('Выглядит хорошо!');
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector('.ProseMirror')));
    expect(send).not.toHaveBeenCalled();
  });

  it('restores an internal note with its original audience before posting', async () => {
    writeDraft(newKey,{doc:doc(mine),commentVisibility:{type:'internal'}});
    await show();
    await click('Восстановить');
    expect(editorText()).toBe(mine);
    expect(audience()?.selectedOptions[0]?.textContent).toBe('Внутренняя заметка');
    await click('Отправить');
    expect(send).toHaveBeenCalledExactlyOnceWith('/issues/DOST-4/comments','POST',expect.anything(),{
      body:doc(mine),captcha:undefined,visibility:{type:'internal'},
    });
    expect(readDraft(newKey)).toBeUndefined();
  });

  it('uses a fresh activity query when the comment order changes', async () => {
    await show();
    await click('Комментарии');
    const order = host.querySelector<HTMLSelectElement>('select[aria-label="Порядок комментариев"]')!;
    expect(order.value).toBe('newest');
    await act(async () => {
      order.value = 'oldest';
      order.dispatchEvent(new Event('change',{bubbles:true}));
    });
    expect(usePages).toHaveBeenCalledWith('/issues/DOST-4/activity?kind=comments&order=oldest',0);
  });
});

function showCreate(description?: string) {
  const project = {id: 'delivery', name: 'Платформа доставки', actions: ['issue.create']} as Project;
  const current = issue(2);
  const options = {types: [current.type], priorities: [current.priority], statuses: [current.status]};
  vi.mocked(useResource).mockImplementation(path => path?.includes('/screens/create?') ? {...linked, data: null} : linked);
  return render(<CreateIssueFields project={project} options={options} request={{description}}
    draft={{title: current.title, type: current.type}} setDraft={vi.fn()} close={vi.fn()} createdHidden={vi.fn()} />);
}

it('waits for the create description renderer and pins it before the first keystroke', async () => {
  renderer.current = undefined;
  await showCreate(theirs);
  expect(host.querySelector('input[name="title"]')).not.toBeNull();
  expect(host.querySelector('.loading[role="status"]')?.textContent).toBe('Загрузка редактора…');
  expect(host.querySelector('.issue-text-field')).toBeNull();
  renderer.current = 'plain';
  await showCreate(theirs);
  const field = host.querySelector<HTMLTextAreaElement>('.issue-text-field textarea');
  expect(field?.value).toBe(theirs);
  field!.focus();
  renderer.current = 'rich';
  await showCreate(theirs);
  expect(document.activeElement).toBe(field);
  expect(host.querySelector<HTMLTextAreaElement>('.issue-text-field textarea')?.value).toBe(theirs);
});

it('restores a plain create draft when project settings arrive', async () => {
  const key = draftKey({user: 'maya', scope: 'new:delivery', field: 'description'});
  writeDraft(key, {text: mine});
  renderer.current = undefined;
  await showCreate();
  await act(async () => {window.dispatchEvent(new Event('pagehide'));});
  expect(readDraft(key)).toMatchObject({text: mine});
  renderer.current = 'plain';
  await showCreate();
  await click('Восстановить');
  expect(host.querySelector<HTMLTextAreaElement>('.issue-text-field textarea')?.value).toBe(mine);
});


it('the expanded reaction picker finds a localized emoji and sends the encoded glyph', async () => {
  const comment:IssueComment = {
    id:'note',issueId:'cargo',authorId:author.id,author,body:theirs,bodyDocument:doc(theirs),version:1,
    createdAt:timestamp,editedAt:null,visibility:{type:'internal'},pinned:true,reactions:[],
  };
  const path = '/issues/DOST-4/comments/note';
  vi.mocked(command).mockResolvedValue(comment);
  await render(<CommentReactions comment={comment} path={path} canReact refresh={vi.fn()} />);
  await click('Добавить реакцию');
  await click('Все эмодзи');
  const search = host.querySelector<HTMLInputElement>('input[type=search]')!;
  expect(document.activeElement).toBe(search);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(search,'ракета');
    search.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await act(async () => search.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true})));
  expect(command).toHaveBeenCalledExactlyOnceWith(path+'/reactions/'+encodeURIComponent('🚀'),'PUT');
  expect(document.activeElement).toBe(button('Добавить реакцию'));
});
