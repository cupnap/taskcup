// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RichDocument } from '@taskcup/shared';
import { IssueTextField } from './MentionEditor';

vi.mock('../../session', () => ({useSession: () => ({user: {id: 'editor', actions: []}})}));

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const fieldLabel = 'Описание';
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content}) as RichDocument;
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string) => ({type: 'text', text: value});
const cell = (value: string, colspan?: number) => ({type: 'tableCell', ...(colspan ? {attrs: {colspan}} : {}), content: [p(text(value))]});
const row = (...cells: unknown[]) => ({type: 'tableRow', content: cells});
const marks = [{type: 'link', attrs: {href: 'https://example.test/' + 'path/'.repeat(400)}}];
const inventory = doc({type: 'table', content: Array.from({length: 300}, (_, index) =>
  row(cell('Паллета ' + (index + 1)), cell('Рампа 2'), cell('Сверено')))});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

function show(value: RichDocument) {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(
    <IssueTextField label={fieldLabel} value={{doc: value}} onChange={() => undefined} scope={{issueKey: 'DOST-4', projectId: 'p1'}} />,
  ));
  return host;
}

describe('document limits in the issue text field', () => {
  it('accepts a 300 row inventory table without a warning', () => {
    expect(show(inventory).querySelector('[role="alert"]')).toBeNull();
  });

  it('opens a Jira-sized description with every Unicode character intact', () => {
    const value = 'заказ😀'.repeat(5460) + 'КОНЕЦ😀!';
    const host = show(doc(p(text(value))));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('.tiptap')?.textContent).toBe(value);
  });

  it('explains a document that is too large before it is saved', () => {
    const alert = show(doc(...Array.from({length: 400}, (_, index) => p({type: 'text', text: 'ссылка ' + index, marks})))).querySelector('[role="alert"]');
    expect(alert?.textContent).toMatch(/^Текст слишком большой для сохранения: \d[\d\s ]* КБ из 512 КБ\./);
  });

  it('names the table limits when merged cells make a table too large', () => {
    const header = row(...Array.from({length: 2}, () => cell('Зона', 50)));
    const area = doc({type: 'table', content: [header, ...Array.from({length: 1500}, (_, index) => row(cell('Ряд ' + index)))]});
    expect(show(area).querySelector('[role="alert"]')?.textContent).toMatch(/^Таблица слишком большая: не больше 100 столбцов и 10[\s ]?000 ячеек/);
  });
});
