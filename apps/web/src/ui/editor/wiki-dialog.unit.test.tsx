// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RichDocument } from '@taskcup/shared';
import { WikiDialog } from './popovers/pickers';
import { RichEditor } from './RichEditor';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const rect = () => ({x: 0, y: 0, top: 0, left: 0, bottom: 16, right: 0, width: 0, height: 16, toJSON: () => ({})}) as DOMRect;
Range.prototype.getClientRects = () => [rect()] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = rect;
document.elementFromPoint = () => null;
Element.prototype.scrollIntoView = () => {};

const label = 'Описание';
const member = '6f1c2b8e-3d4a-4b5c-9d6e-7f8091a2b3c4';
const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};
const initial = {type: 'doc', version: 1, content: [
  {type: 'heading', attrs: {level: 2}, content: [text('План разгрузки')]},
  {type: 'paragraph', content: [text('Проверено', [{type: 'textColor', attrs: {color: '#bf2600'}}]), text(' — '), {type: 'mention', attrs: {id: member}}]},
  {type: 'panel', attrs: {panelType: 'warning'}, content: [{type: 'paragraph', content: [text('Хрупкий груз')]}]},
]} as RichDocument;

let editorRoot: Root;
let dialogRoot: Root;
let host: HTMLDivElement;
let latest: RichDocument;
const close = vi.fn();

const editor = () => (host.querySelector('.ProseMirror') as HTMLElement & {editor: Editor}).editor;
const area = () => host.querySelector('.rt-wiki textarea') as HTMLTextAreaElement;
const button = (name: string) => [...host.querySelectorAll('.rt-wiki button')].find((item) => item.textContent === name) as HTMLButtonElement;

async function openDialog() {
  const box = document.createElement('div');
  host.append(box);
  dialogRoot = createRoot(box);
  await act(async () => dialogRoot.render(<WikiDialog editor={editor()} close={close} />));
}
async function write(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area(), value);
    area().dispatchEvent(new Event('input', {bubbles: true}));
  });
}

beforeEach(async () => {
  close.mockReset();
  host = document.createElement('div');
  document.body.append(host);
  editorRoot = createRoot(host);
  latest = initial;
  await act(async () => editorRoot.render(<RichEditor label={label} value={initial} onChange={(document) => {latest = document;}}
    mentionName={(id) => id === member ? 'Соавтор Документа' : undefined} />));
  await openDialog();
});
afterEach(() => {
  act(() => {
    dialogRoot.unmount();
    editorRoot.unmount();
  });
  host.remove();
});


describe('insert markup at the cursor', () => {
  it('starts empty and inserts a new introduction before the first document block (review A)', async () => {
    expect(area().value).toBe('');
    expect(host.querySelector('.rt-wiki input[type="radio"]')).toBeNull();
    expect(button('Вставить').disabled).toBe(true);
    await act(async () => {editor().commands.setTextSelection(1);});
    await write('Новая вводная строка');
    expect(button('Вставить')).toBeDefined();
    await act(async () => button('Вставить').click());
    expect(latest.content).toEqual([{type: 'paragraph', content: [text('Новая вводная строка')]}, ...initial.content]);
    await act(async () => {editor().commands.undo();});
    expect(latest).toEqual(initial);
  });

  it.each([
    ['B', '```sh\nmake up', ['codeBlock']],
    ['C', '- шаг\n  ```\n  make up\nдальше текст', ['bulletList', 'paragraph']],
    ['D', '{code}\nmake up{code}\n\nдальше текст', ['codeBlock', 'paragraph']],
  ])('keeps code and everything outside the insertion (review %s)', async (_case, markup, inserted) => {
    const cursor = editor().state.doc.child(0).nodeSize + 1;
    await act(async () => {editor().commands.setTextSelection(cursor);});
    await write(markup);
    expect(button('Вставить')).toBeDefined();
    await act(async () => button('Вставить').click());
    expect(close).toHaveBeenCalledOnce();
    expect(latest.content[0]).toEqual(initial.content[0]);
    expect(latest.content.slice(-2)).toEqual(initial.content.slice(-2));
    expect(latest.content.slice(1, -2).map((block) => block.type)).toEqual(inserted);
    expect(JSON.stringify(latest.content.slice(1, -2))).toContain('make up');
    if (inserted.length > 1) expect(latest.content.at(-3)).toEqual({type: 'paragraph', content: [text('дальше текст')]});
  });
});
