// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RichDocument } from '@taskcup/shared';
import { RichView } from './RichView';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const person = '6f1c2a4e-91b7-4d3e-8a55-0c2f7d9e1b34';
const stranger = '11111111-2222-4333-8444-555555555555';
const picture = '0b8f6c1d-2e3a-4f5b-9c7d-8e9f0a1b2c3d';
const removed = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const scheme = (document: RichDocument['content']): RichDocument => ({type: 'doc', version: 1, content: document});
const media = (id: string) => id === picture ? {url: '/api/issues/DOST-4/attachments/' + id, name: 'схема склада.png', preview: true} : undefined;
const checklist = (...items: [string, 'TODO' | 'DONE'][]) => scheme([{type: 'taskList', content: items.map(([text, state], index) => (
  {type: 'taskItem', attrs: {localId: 'item' + index, state}, content: [{type: 'text', text}]}))}]);
const names = (id: string) => id === person ? 'Упомянутый Пользователь' : undefined;

const hostile = scheme([
  {type: 'paragraph', content: [
    {type: 'text', text: '<script>window.bad = 1</script>'},
    {type: 'text', text: 'опасная', marks: [{type: 'link', attrs: {href: 'javascript:alert(1)'}}]},
    {type: 'text', text: 'вторая', marks: [{type: 'link', attrs: {href: ' JaVaScRiPt:alert(1)'}}]},
    {type: 'text', text: 'данные', marks: [{type: 'link', attrs: {href: 'data:text/html,<b>x</b>'}}]},
    {type: 'text', text: 'регламент', marks: [{type: 'link', attrs: {href: 'https://wiki.example/регламент'}}, {type: 'strong'}]},
  ]},
]);

describe('read-only rich view', () => {
  afterEach(() => document.body.replaceChildren());

  it('escapes markup and never turns unsafe links into href', () => {
    const html = renderToStaticMarkup(<RichView document={hostile} />);
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;window.bad = 1&lt;/script&gt;');
    expect(html).not.toMatch(/href="(javascript|data|\s)/i);
    expect(html).toContain('<a href="https://wiki.example/%D1%80%D0%B5%D0%B3%D0%BB%D0%B0%D0%BC%D0%B5%D0%BD%D1%82" rel="noopener noreferrer nofollow" target="_blank"><strong>регламент</strong></a>');
    expect(html.match(/<a /g)).toHaveLength(1);
  });

  it('shows images only for attachments of the issue and names mentions from the API', () => {
    const html = renderToStaticMarkup(<RichView mentionName={names} media={media} document={scheme([
      {type: 'paragraph', content: [{type: 'mention', attrs: {id: person}}, {type: 'text', text: ' и '}, {type: 'mention', attrs: {id: stranger}}]},
      {type: 'mediaSingle', attrs: {layout: 'center', width: 50}, content: [{type: 'media', attrs: {type: 'file', id: picture, alt: 'Схема'}}]},
      {type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: removed}}]},
      {type: 'paragraph', content: [{type: 'mediaInline', attrs: {type: 'file', id: removed}}]},
    ])} />);
    expect(html).toContain('@Упомянутый Пользователь');
    expect(html).toContain('@Недоступный пользователь');
    expect(html).toContain('<img src="/api/issues/DOST-4/attachments/' + picture + '" alt="Схема"');
    expect(html).not.toContain(removed);
    expect(html.match(/Вложение недоступно/g)).toHaveLength(2);
  });

  it('names team mentions by their key and marks an unavailable team as a team', () => {
    const team = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
    const html = renderToStaticMarkup(<RichView mentionName={key => key === 'team:' + team ? 'Смена курьеров' : undefined} document={scheme([
      {type: 'paragraph', content: [{type: 'mention', attrs: {id: team, kind: 'team'}}, {type: 'text', text: ' и '},
        {type: 'mention', attrs: {id: stranger, kind: 'team'}}]},
    ])} />);
    expect(html).toContain('@Смена курьеров');
    expect(html.replace(/<[^>]+>/g, '')).not.toContain(team);
    expect(html).toContain('href="/teams/' + team + '"');
    expect(html).toContain('@Недоступная команда');
  });

  it('renders code with highlighting and a copy button, panels, expands and scrollable tables', () => {
    const html = renderToStaticMarkup(<RichView document={scheme([
      {type: 'codeBlock', attrs: {language: 'typescript'}, content: [{type: 'text', text: 'const зона = "<b>";'}]},
      {type: 'panel', attrs: {panelType: 'warning'}, content: [{type: 'paragraph', content: [{type: 'text', text: 'Хрупкий груз'}]}]},
      {type: 'expand', attrs: {title: 'Подробности приёмки'}, content: [{type: 'paragraph', content: [{type: 'text', text: 'Скрыто'}]}]},
      {type: 'table', content: [{type: 'tableRow', content: [
        {type: 'tableHeader', attrs: {background: '#b3d4ff'}, content: [{type: 'paragraph', content: [{type: 'text', text: 'Зона'}]}]},
      ]}]},
    ])} />);
    expect(html).toContain('<span class="hljs-keyword">const</span>');
    expect(html).toContain('&quot;&lt;b&gt;&quot;');
    expect(html).toContain('Копировать');
    expect(html).toContain('aria-label="Панель «Внимание»"');
    expect(html).toMatch(/<details class="rt-expand"><summary>.*Подробности приёмки/);
    expect(html).toContain('class="rt-table-wrap" role="region"');
  });

  it('keeps checklist boxes read-only without permission', () => {
    const html = renderToStaticMarkup(<RichView document={checklist(['Сверить накладную', 'DONE'], ['Проверить пломбы', 'TODO'])} />);
    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });

  it('toggles a checklist item optimistically and rolls it back when the request fails', async () => {
    const document = checklist(['Проверить пломбы', 'TODO']);
    let reject!: (error: Error) => void;
    const toggle = vi.fn(() => new Promise<void>((_resolve, fail) => {reject = fail;}));
    const host = window.document.createElement('div');
    window.document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<RichView document={document} onToggleTask={toggle} />));
    const box = host.querySelector('input[type=checkbox]') as HTMLInputElement;
    expect(box.disabled).toBe(false);
    await act(async () => box.click());
    expect(toggle).toHaveBeenCalledWith('item0', 'DONE');
    expect((host.querySelector('input[type=checkbox]') as HTMLInputElement).checked).toBe(true);
    await act(async () => reject(new Error('CONFLICT')));
    expect((host.querySelector('input[type=checkbox]') as HTMLInputElement).checked).toBe(false);
    expect(host.querySelector('[role=alert]')?.textContent).toBe('Не удалось изменить пункт чеклиста.');
    act(() => root.unmount());
  });

  it('keeps a pending item busy and checked while another item fails and rolls back alone', async () => {
    const document = checklist(['Проверить пломбы', 'TODO'], ['Сверить накладную', 'TODO']);
    const pending: ((error?: Error) => void)[] = [];
    const toggle = vi.fn(() => new Promise<void>((resolve, fail) => {pending.push((error) => error ? fail(error) : resolve());}));
    const host = window.document.createElement('div');
    window.document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<RichView document={document} onToggleTask={toggle} />));
    const boxes = () => [...host.querySelectorAll('input[type=checkbox]')] as HTMLInputElement[];
    await act(async () => boxes()[0]!.click());
    await act(async () => boxes()[1]!.click());
    await act(async () => pending[0]!(new Error('CONFLICT')));
    expect(boxes().map((box) => [box.checked, box.disabled])).toEqual([[false, false], [true, true]]);
    await act(async () => pending[1]!());
    expect(boxes().map((box) => [box.checked, box.disabled])).toEqual([[false, false], [true, false]]);
    act(() => root.unmount());
  });
});
