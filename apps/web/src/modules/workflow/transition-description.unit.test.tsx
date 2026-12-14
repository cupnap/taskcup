// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { documentToMarkdown, type Issue, type IssuePatch, type IssueTransition, type RichDocument } from '@taskcup/shared';
import { usePages } from '../../ui/hooks';
import { useReadyFieldRenderer } from '../editor/api';
import { TransitionDialog } from './issue-extensions';

vi.mock('../editor/api', () => ({useReadyFieldRenderer: vi.fn(() => 'rich'), useChecklistTemplates: () => []}));
vi.mock('../../session', () => ({useSession: () => ({projectVersion: 0, user: {id: 'maya', name: 'Упомянутый Пользователь'}})}));
vi.mock('../../ui/hooks', async (original) => ({
  ...(await original<typeof import('../../ui/hooks')>()),
  usePages: vi.fn(),
}));

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const rect = () => ({x: 0, y: 0, top: 0, left: 0, bottom: 16, right: 0, width: 0, height: 16, toJSON: () => ({})}) as DOMRect;
Range.prototype.getClientRects = () => [rect()] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = rect;
document.elementFromPoint = () => null;
Element.prototype.scrollIntoView = () => {};
HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {this.open = true;};
HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {this.open = false;};

const text = (value: string) => ({type: 'text', text: value});
const checklist = {type: 'taskList', content: [
  {type: 'taskItem', attrs: {localId: 'seal', state: 'TODO'}, content: [text('Проверить пломбы на всех секциях')]},
  {type: 'taskItem', attrs: {localId: 'gate', state: 'DONE'}, content: [text('Открыть ворота рампы №4')]},
]};
const panel = {type: 'panel', attrs: {panelType: 'warning'}, content: [{type: 'paragraph', content: [text('Хрупкий груз')]}]};
const document1 = {type: 'doc', version: 1, content: [checklist, panel, {type: 'paragraph', content: [text('Осмотр')]}]} as RichDocument;
const option = {id: 'default', name: 'Задача', position: 1, isDefault: true};
const author = {id: 'maya', name: 'Упомянутый Пользователь'};
const issue: Issue = {
  id: 'cargo', projectId: 'delivery', key: 'DOST-4', number: 4, title: 'Приёмка фуры из Казани',
  description: documentToMarkdown(document1), descriptionDocument: document1, descriptionVersion: 3, version: '1767225600.000000',
  type: {...option, epic: false, subtask: false}, status: {...option, category: 'todo', name: 'В работе'},
  priority: {...option, name: 'Средний'}, typeId: option.id, statusId: option.id, priorityId: option.id,
  author, authorId: author.id, assignee: null, assigneeId: null, parentId: null, labels: [], dueDate: null,
  createdAt: '2026-11-29T08:00:00Z', updatedAt: '2026-11-29T08:00:00Z', resolvedAt: null,
  actions: ['issue.view', 'issue.edit'],
};
const status = {...option, id: 'accepted', name: 'Принять', category: 'done', color: '#268449'} as unknown as IssueTransition;
const screen = {name: 'Приёмка', fields: ['description'], required: ['description']};

let root: Root;
let host: HTMLDivElement;
const save = vi.fn<(patch: IssuePatch) => Promise<void>>();
const close = vi.fn();
const emptyPage = {items: [], busy: false, hasMore: false, loaded: true, more: vi.fn(), error: undefined};

async function open(current = issue) {
  await act(async () => root.render(<MemoryRouter>
    <TransitionDialog issue={current} status={status} screen={screen} save={save} close={close} />
  </MemoryRouter>));
}
const updatedElsewhere: Issue = {
  ...issue, descriptionVersion: 4,
  descriptionDocument: {...document1, content: [{type: 'paragraph', content: [{type: 'text', text: 'Терминал закрыт'}]}]},
  description: 'Терминал закрыт',
};

const addNote = () => act(async () => {
  const {view} = (host.querySelector('.ProseMirror') as HTMLElement & {editor: Editor}).editor;
  view.dispatch(view.state.tr.insertText(' без замечаний', view.state.doc.content.size - 1));
});
const submit = () => act(async () => {
  [...host.querySelectorAll('button')].find((button) => button.textContent === 'Принять')!.click();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useReadyFieldRenderer).mockReturnValue('rich');
  save.mockResolvedValue();
  vi.mocked(usePages).mockImplementation(() => emptyPage as never);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('the transition screen edits the description document', () => {
  it('a note typed on the screen is sent with the checklist and panel as they were and with the base version', async () => {
    await open();
    await addNote();
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith({
      statusId: 'accepted', descriptionVersion: 3,
      description: {...document1, content: [checklist, panel, {type: 'paragraph', content: [text('Осмотр без замечаний')]}]},
    });
    expect(close).toHaveBeenCalled();
  });

  it('an untouched description is not sent at all', async () => {
    await open();
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith({statusId: 'accepted'});
  });

  it('keeps the version of the edited document after another author saves a newer description', async () => {
    await open();
    await addNote();
    await open(updatedElsewhere);
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith({
      statusId: 'accepted', descriptionVersion: 3,
      description: {...document1, content: [checklist, panel, {type: 'paragraph', content: [text('Осмотр без замечаний')]}]},
    });
  });

  it('loads the newer description if it arrived before editing began', async () => {
    await open();
    await open(updatedElsewhere);
    await addNote();
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith({
      statusId: 'accepted', descriptionVersion: 4,
      description: {...document1, content: [{type: 'paragraph', content: [text('Терминал закрыт без замечаний')]}]},
    });
  });

  it('in plain text mode the screen sends literal text and leaves untouched text out', async () => {
    vi.mocked(useReadyFieldRenderer).mockReturnValue('plain');
    await open();
    const area = host.querySelector('textarea')!;
    expect(area.value).toBe(issue.description);
    await submit();
    expect(save).toHaveBeenLastCalledWith({statusId: 'accepted'});
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, area.value + '\n\nОсмотрено');
      area.dispatchEvent(new Event('input', {bubbles: true}));
    });
    await submit();
    expect(save).toHaveBeenLastCalledWith({statusId: 'accepted', description: issue.description + '\n\nОсмотрено', descriptionVersion: 3});
  });
});
