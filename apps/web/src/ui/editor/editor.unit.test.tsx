// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as shared from '@taskcup/shared';
import { checkDocument, emptyDocument, type RichDocument } from '@taskcup/shared';
import { filterItems, insertItems } from './commands';
import { emojis } from './emoji';
import { RichEditor, type RichEditorProps } from './RichEditor';

vi.mock('@taskcup/shared', async (original) => {
  const actual = await original<typeof import('@taskcup/shared')>();
  return {...actual, looksLikeWiki: vi.fn(actual.looksLikeWiki), wikiToDocument: vi.fn(actual.wikiToDocument)};
});

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const rect = () => ({x: 0, y: 0, top: 0, left: 0, bottom: 16, right: 0, width: 0, height: 16, toJSON: () => ({})}) as DOMRect;
Range.prototype.getClientRects = () => [rect()] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = rect;
document.elementFromPoint = () => null;
Element.prototype.scrollIntoView = () => {};
if (!('ClipboardEvent' in globalThis))
  Reflect.set(globalThis, 'ClipboardEvent', class extends Event {clipboardData: DataTransfer | null = null;});

const label = 'Описание';
let root: Root;
let host: HTMLDivElement;
let latest: RichDocument;

async function mount(props: Partial<RichEditorProps> = {}) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  latest = emptyDocument();
  await act(async () => root.render(
    <RichEditor label={label} value={emptyDocument()} onChange={(document) => {latest = document;}} {...props} />,
  ));
  return view();
}
const view = () => (host.querySelector('.ProseMirror') as HTMLElement & {editor: Editor}).editor.view;

async function type(text: string) {
  for (const char of text) {
    await act(async () => {
      const current = view();
      const {from, to} = current.state.selection;
      const handled = current.someProp('handleTextInput', (handler) => handler(current, from, to, char, () => current.state.tr.insertText(char, from, to)));
      if (!handled) current.dispatch(current.state.tr.insertText(char, from, to));
    });
  }
}
async function press(key: string, modifiers: KeyboardEventInit = {}) {
  await act(async () => {
    const current = view();
    const event = new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true, ...modifiers});
    if (!current.someProp('handleKeyDown', (handler) => handler(current, event))) current.dom.dispatchEvent(event);
  });
}
async function fresh() {
  await act(async () => root.render(<RichEditor key={Math.random()} label={label} value={emptyDocument()} onChange={(document) => {latest = document;}} />));
}

describe('rich text editor', () => {
  beforeEach(() => {
    vi.mocked(shared.looksLikeWiki).mockClear();
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('formats blocks and inline text from Markdown typing shortcuts', async () => {
    await mount();
    const cases: [string, (document: RichDocument) => unknown][] = [
      ['## Сроки поставки', (document) => document.content[0]],
      ['**жирный** ', (document) => (document.content[0] as {content: unknown[]}).content[0]],
      ['*курсив* ', (document) => (document.content[0] as {content: unknown[]}).content[0]],
      ['_курсив_ ', (document) => (document.content[0] as {content: unknown[]}).content[0]],
      ['`make up` ', (document) => (document.content[0] as {content: unknown[]}).content[0]],
      ['~~отменено~~ ', (document) => (document.content[0] as {content: unknown[]}).content[0]],
      ['- пункт', (document) => document.content[0]?.type],
      ['* пункт', (document) => document.content[0]?.type],
      ['1. пункт', (document) => document.content[0]?.type],
      ['[] сверить', (document) => document.content[0]?.type],
      ['> цитата', (document) => document.content[0]?.type],
      ['``` ', (document) => document.content[0]?.type],
    ];
    const results: unknown[] = [];
    for (const [input, pick] of cases) {
      await fresh();
      await type(input);
      results.push(pick(latest));
      expect(checkDocument(latest).ok).toBe(true);
    }
    expect(results).toEqual([
      {type: 'heading', attrs: {level: 2}, content: [{type: 'text', text: 'Сроки поставки'}]},
      {type: 'text', text: 'жирный', marks: [{type: 'strong'}]},
      {type: 'text', text: 'курсив', marks: [{type: 'em'}]},
      {type: 'text', text: 'курсив', marks: [{type: 'em'}]},
      {type: 'text', text: 'make up', marks: [{type: 'code'}]},
      {type: 'text', text: 'отменено', marks: [{type: 'strike'}]},
      'bulletList', 'bulletList', 'orderedList', 'taskList', 'blockquote', 'codeBlock',
    ]);
    await fresh();
    await type('---');
    expect(latest.content.map((node) => node.type)).toContain('rule');
  });

  it('applies hotkeys for bold, italic, underline and lists', async () => {
    await mount();
    await type('Склад');
    await act(async () => {view().dispatch(view().state.tr.setSelection(TextSelection.create(view().state.doc, 1, 6)));});
    await press('b', {ctrlKey: true});
    await press('i', {ctrlKey: true});
    await press('u', {ctrlKey: true});
    expect((latest.content[0] as {content: {marks: unknown[]}[]}).content[0]!.marks).toEqual([{type: 'strong'}, {type: 'em'}, {type: 'underline'}]);
    await press('8', {ctrlKey: true, shiftKey: true});
    expect(latest.content[0]?.type).toBe('bulletList');
    await press('7', {ctrlKey: true, shiftKey: true});
    expect(latest.content[0]?.type).toBe('orderedList');
  });

  it('opens the slash menu, filters by Russian and English names and inserts with the keyboard', async () => {
    await mount();
    await type('/табл');
    const list = host.querySelector('[role=listbox]')!;
    expect(list.getAttribute('aria-label')).toBe('Элементы для вставки');
    expect(list.querySelector('[aria-selected=true]')?.textContent).toContain('Таблица');
    expect(view().dom.getAttribute('aria-activedescendant')).toBe(list.querySelector('[aria-selected=true]')!.id);
    await press('Enter');
    expect(host.querySelector('[role=listbox]')).toBeNull();
    expect(latest.content[0]).toMatchObject({type: 'table', content: [{content: [{type: 'tableHeader'}, {type: 'tableHeader'}, {type: 'tableHeader'}]}, {}, {}]});
    expect(checkDocument(latest).ok).toBe(true);

    await fresh();
    await type('/panel');
    await press('ArrowDown');
    expect(host.querySelector('[aria-selected=true]')?.textContent).toContain('Панель «Заметка»');
    await press('Enter');
    expect(latest.content[0]).toMatchObject({type: 'panel', attrs: {panelType: 'note'}});

    await fresh();
    await type('/zzzz');
    expect(host.querySelector('[role=status]')?.textContent).toBe('Ничего не найдено');
    await press('Escape');
    expect(host.querySelector('[role=listbox]')).toBeNull();
  });

  it('filters slash items by both languages and keywords', () => {
    const ids = (query: string) => filterItems(insertItems, query).map((item) => item.id);
    expect(ids('код')[0]).toBe('codeBlock');
    expect(ids('code')[0]).toBe('codeBlock');
    expect(ids('чеклист')).toEqual(expect.arrayContaining(['taskList', 'template']));
    expect(ids('action')).toContain('taskList');
    expect(ids('статус')).toEqual(['status']);
    expect(ids('')).toHaveLength(insertItems.length);
  });

  it('suggests teams for @ and inserts a team mention node', async () => {
    const team = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
    const searchPeople = vi.fn(async () => [{id: team, name: 'Смена курьеров', kind: 'team' as const}]);
    await mount({searchPeople});
    await type('Передать @См');
    await act(async () => vi.waitFor(() => expect(searchPeople).toHaveBeenCalled()));
    expect(host.querySelector('[role=option]')?.textContent).toContain('Команда');
    await press('Enter');
    expect((latest.content[0] as {content: unknown[]}).content).toEqual([
      {type: 'text', text: 'Передать '}, {type: 'mention', attrs: {id: team, kind: 'team'}}, {type: 'text', text: ' '},
    ]);
    expect(host.querySelector('.rt-mention')?.textContent).toBe('@Смена курьеров');
  });

  it('suggests people for @ and inserts a mention node with the user id', async () => {
    const searchPeople = vi.fn(async () => [{id: '6f1c2a4e-91b7-4d3e-8a55-0c2f7d9e1b34', name: 'Упомянутый Пользователь'}]);
    await mount({searchPeople});
    await type('Привет @Упомянутый');
    await act(async () => vi.waitFor(() => expect(searchPeople).toHaveBeenCalled()));
    expect(searchPeople).toHaveBeenCalledTimes(1);
    expect(searchPeople).toHaveBeenCalledWith('Упомянутый', expect.any(AbortSignal));
    expect(host.querySelector('[role=listbox]')?.getAttribute('aria-label')).toBe('Упомянуть коллегу или команду');
    await press('Enter');
    expect((latest.content[0] as {content: unknown[]}).content).toEqual([
      {type: 'text', text: 'Привет '}, {type: 'mention', attrs: {id: '6f1c2a4e-91b7-4d3e-8a55-0c2f7d9e1b34'}}, {type: 'text', text: ' '},
    ]);
  });

  it('autocompletes :emoji: names', async () => {
    await mount();
    await type('Готово :rock');
    expect(host.querySelector('[aria-selected=true]')?.textContent).toContain('🚀');
    await press('Enter');
    expect((latest.content[0] as {content: unknown[]}).content).toContainEqual({type: 'emoji', attrs: {shortName: ':rocket:', text: '🚀'}});
  });

  it('converts pasted wiki markup through the shared parser and keeps other text as it is', async () => {
    vi.mocked(shared.looksLikeWiki).mockReturnValueOnce(true);
    vi.mocked(shared.wikiToDocument).mockReturnValueOnce({type: 'doc', version: 1, content: [
      {type: 'heading', attrs: {level: 2}, content: [{type: 'text', text: 'Приёмка'}]},
    ]});
    await mount();
    const paste = (text: string, html = '') => act(async () => {
      const current = view();
      const event = Object.assign(new Event('paste'), {clipboardData: {files: [], getData: (kind: string) => kind === 'text/plain' ? text : kind === 'text/html' ? html : ''}});
      current.someProp('handlePaste', (handler) => handler(current, event as unknown as ClipboardEvent, current.state.doc.slice(0, 0)));
    });
    await paste('h2. Приёмка');
    expect(shared.looksLikeWiki).toHaveBeenCalledWith('h2. Приёмка');
    expect(shared.wikiToDocument).toHaveBeenCalledWith('h2. Приёмка');
    expect(latest.content[0]).toEqual({type: 'heading', attrs: {level: 2}, content: [{type: 'text', text: 'Приёмка'}]});
    vi.mocked(shared.wikiToDocument).mockClear();
    await paste('обычный текст', '<p>обычный текст</p>');
    expect(shared.wikiToDocument).not.toHaveBeenCalled();
  });

  it('parses pasted HTML only through the schema: no external images, no script links', async () => {
    await mount();
    await act(async () => {
      view().pasteHTML('<p>Схема <img src="https://evil.example/track.png"> и <a href="javascript:alert(1)">ссылка</a>'
        + ' <a href="https://docs.example/a">док</a><script>window.bad=1</script></p><table><tr><th>Зона</th></tr><tr><td>А</td></tr></table>');
    });
    const json = JSON.stringify(latest);
    expect(json).not.toContain('evil.example');
    expect(json).not.toContain('javascript');
    expect(json).not.toContain('window.bad');
    expect(json).toContain('"href":"https://docs.example/a"');
    expect(latest.content.map((node) => node.type)).toContain('table');
    expect(checkDocument(latest).ok).toBe(true);
  });

  it('explains that files cannot be pasted before the issue exists', async () => {
    await mount();
    await act(async () => {
      const current = view();
      const event = Object.assign(new Event('paste'), {clipboardData: {files: [new File(['x'], 'скриншот.png', {type: 'image/png'})], getData: () => ''}});
      current.someProp('handlePaste', (handler) => handler(current, event as unknown as ClipboardEvent, current.state.doc.slice(0, 0)));
    });
    expect(host.querySelector('.rt-notice')?.textContent).toBe('Файлы можно вставить после создания задачи.');
  });

  it('uploads pasted images as attachments and inserts them as media', async () => {
    const upload = vi.fn(async (file: File) => ({id: '0b8f6c1d-2e3a-4f5b-9c7d-8e9f0a1b2c3d', name: file.name, contentType: file.type, preview: true}));
    await mount({upload, mediaUrl: (id) => '/api/issues/DOST-4/attachments/' + id});
    await act(async () => {
      const current = view();
      const event = Object.assign(new Event('paste'), {clipboardData: {files: [new File(['x'], 'скриншот.png', {type: 'image/png'})], getData: () => ''}});
      current.someProp('handlePaste', (handler) => handler(current, event as unknown as ClipboardEvent, current.state.doc.slice(0, 0)));
    });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(latest.content).toContainEqual({type: 'mediaSingle', attrs: {layout: 'center'}, content: [
      {type: 'media', attrs: {type: 'file', id: '0b8f6c1d-2e3a-4f5b-9c7d-8e9f0a1b2c3d', alt: 'скриншот.png'}},
    ]});
    expect(host.querySelector('img')?.getAttribute('src')).toBe('/api/issues/DOST-4/attachments/0b8f6c1d-2e3a-4f5b-9c7d-8e9f0a1b2c3d');
  });

  it('inserts a previewable non-image file as an inline file reference, not an image', async () => {
    const upload = vi.fn(async (file: File) => ({id: '5d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d', name: file.name, contentType: file.type, preview: true}));
    await mount({upload, mediaUrl: (id) => '/api/issues/DOST-4/attachments/' + id});
    await act(async () => {
      const current = view();
      const event = Object.assign(new Event('paste'), {clipboardData: {files: [new File(['Акт'], 'Акт приёмки.txt', {type: 'text/plain'})], getData: () => ''}});
      current.someProp('handlePaste', (handler) => handler(current, event as unknown as ClipboardEvent, current.state.doc.slice(0, 0)));
    });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(latest.content)).not.toContain('mediaSingle');
    expect(JSON.stringify(latest.content)).toContain('5d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d');
    expect(host.querySelector('img[src$="5d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d"]')).toBeNull();
  });

  it('hands Escape to the owner only when no menu or popover is open', async () => {
    const onEscape = vi.fn();
    await mount({onEscape});
    await type('Черновик: вторая смена');
    const escape = () => act(async () => {
      const event = new KeyboardEvent('keydown', {key: 'Escape', keyCode: 27, bubbles: true, cancelable: true} as KeyboardEventInit);
      const current = view();
      if (!current.someProp('handleKeyDown', (handler) => handler(current, event))) event.preventDefault();
      host.querySelector('.ProseMirror')!.parentElement!.dispatchEvent(event);
    });
    await escape();
    expect(onEscape).toHaveBeenCalledTimes(1);
    await type(' /та');
    await escape();
    expect(host.querySelector('[role=listbox]')).toBeNull();
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it('inserts a checklist from a project template with fresh item ids', async () => {
    const template = {id: 't1', projectId: 'p1', name: 'Приёмка паллет', items: ['Сверить накладную', 'Проверить пломбы', 'Подписать акт'],
      createdAt: '2026-11-28T09:00:00Z', updatedAt: '2026-11-28T09:00:00Z'};
    await mount({templates: [template]});
    await type('/шаблон');
    await press('Enter');
    const button = [...host.querySelectorAll('.rt-template-list button')].find((node) => node.textContent?.includes('Приёмка паллет')) as HTMLButtonElement;
    expect(button.textContent).toContain('3 пункта');
    await act(async () => button.click());
    const list = latest.content.find((node) => node.type === 'taskList') as {content: {attrs: {localId: string; state: string}; content: {text: string}[]}[]};
    expect(list.content.map((item) => [item.content[0]!.text, item.attrs.state])).toEqual([
      ['Сверить накладную', 'TODO'], ['Проверить пломбы', 'TODO'], ['Подписать акт', 'TODO'],
    ]);
    const ids = list.content.map((item) => item.attrs.localId);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{10,64}$/);
    expect(checkDocument(latest).ok).toBe(true);
  });

  it('offers only emoji that the shared validator accepts', () => {
    const document = {type: 'doc', version: 1, content: [{type: 'paragraph', content: emojis.map((entry) => ({type: 'emoji', attrs: {shortName: entry.shortName, text: entry.text}}))}]};
    expect(checkDocument(document)).toMatchObject({ok: true});
  });
});
