import { getSchema, type JSONContent } from '@tiptap/core';
import { Node as PmNode } from '@tiptap/pm/model';
import { describe, expect, it } from 'vitest';
import {
  checkDocument, codeLanguages, documentPalette, documentTextColors, highlightColors, markdownToDocument, panelTypes, statusColors, type RichDocument,
} from '@taskcup/shared';
import { documentToEditor, editorToDocument } from './convert';
import { schemaExtensions } from './schema';

const schema = getSchema(schemaExtensions());
const person = '6f1c2a4e-91b7-4d3e-8a55-0c2f7d9e1b34';
const picture = '0b8f6c1d-2e3a-4f5b-9c7d-8e9f0a1b2c3d';
const report = 'c4d5e6f7-a8b9-4c0d-8e1f-2a3b4c5d6e7f';
const text = (value: string, marks?: JSONContent['marks']): JSONContent => ({type: 'text', text: value, ...(marks ? {marks} : {})});
const paragraph = (...content: JSONContent[]): JSONContent => ({type: 'paragraph', content});

const editorDocument: JSONContent = {type: 'doc', content: [
  {type: 'heading', attrs: {level: 2}, content: [text('План приёмки груза на складе «Восток»')]},
  paragraph(
    text('Жирный', [{type: 'bold'}]), text(' курсив', [{type: 'italic'}]), text(' подчёркнутый', [{type: 'underline'}]),
    text(' зачёркнутый', [{type: 'strike'}]), text(' код', [{type: 'code'}]), text('2', [{type: 'subsup', attrs: {type: 'sup'}}]),
    text(' ссылка', [{type: 'link', attrs: {href: 'https://taskcup.example/docs?q=склад', target: '_blank'}}]),
    text(' опасная', [{type: 'link', attrs: {href: 'javascript:alert(1)'}}]),
    text(' красный', [{type: 'textColor', attrs: {color: '#BF2600'}}]),
    text(' чужой цвет', [{type: 'textColor', attrs: {color: '#123456'}}]),
    text(' выделение', [{type: 'backgroundColor', attrs: {color: '#fff0b3'}}]),
    {type: 'hardBreak'},
    {type: 'mention', attrs: {id: person, label: 'Упомянутый Пользователь'}},
    {type: 'emoji', attrs: {shortName: ':rocket:', text: '🚀'}},
    {type: 'date', attrs: {timestamp: '1764288000000'}},
    {type: 'status', attrs: {text: '  В работе ', color: 'blue'}},
    {type: 'status', attrs: {text: '   ', color: 'red'}},
    {type: 'mediaInline', attrs: {id: report, name: 'акт.pdf'}},
  ),
  {type: 'bulletList', content: [{type: 'listItem', content: [paragraph(text('Пункт')), {type: 'orderedList', attrs: {start: 3}, content: [
    {type: 'listItem', content: [paragraph(text('Вложенный'))]},
  ]}]}]},
  {type: 'taskList', content: [
    {type: 'taskItem', attrs: {checked: true, localId: 'pr1Item'}, content: [paragraph(text('Сверить накладную')), {type: 'taskList', content: [
      {type: 'taskItem', attrs: {checked: false, localId: 'pr2Item'}, content: [paragraph(text('Проверить пломбы'))]},
    ]}]},
    {type: 'taskItem', attrs: {checked: false, localId: null}, content: [paragraph()]},
  ]},
  {type: 'blockquote', content: [paragraph(text('Цитата из регламента'))]},
  {type: 'codeBlock', attrs: {language: 'typescript'}, content: [text('const склад = "Восток";\nexport default склад;')]},
  {type: 'codeBlock', attrs: {language: 'brainfuck'}, content: [text('+++')]},
  {type: 'horizontalRule'},
  ...panelTypes.map((panelType) => ({type: 'panel', attrs: {panelType}, content: [paragraph(text('Панель ' + panelType))]})),
  {type: 'expand', attrs: {title: '  Подробности  ', open: false}, content: [paragraph(text('Скрытый текст'))]},
  {type: 'table', attrs: {isNumberColumnEnabled: false, layout: 'default'}, content: [
    {type: 'tableRow', content: [
      {type: 'tableHeader', attrs: {colspan: 1, rowspan: 1, colwidth: [120], background: '#B3D4FF'}, content: [paragraph(text('Зона'))]},
      {type: 'tableHeader', attrs: {colspan: 1, rowspan: 1, colwidth: null, background: null}, content: [paragraph(text('Ответственный'))]},
    ]},
    {type: 'tableRow', content: [
      {type: 'tableCell', attrs: {colspan: 2, rowspan: 1, colwidth: null, background: null}, content: [
        {type: 'nestedExpand', attrs: {title: 'В ячейке'}, content: [paragraph(text('Детали'))]},
      ]},
    ]},
  ]},
  {type: 'mediaSingle', attrs: {id: picture, name: 'схема.png', alt: 'Схема склада', layout: 'center', width: 62.5, mediaWidth: 800, mediaHeight: 600}},
  paragraph(),
  paragraph(),
]};

describe('editor JSON to rich document', () => {
  const document = editorToDocument(editorDocument);

  it('produces a document that the shared validator accepts unchanged', () => {
    const check = checkDocument(document);
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.document).toEqual(document);
  });

  it('maps editor names to ADF names and drops unsafe or unknown values', () => {
    const [heading, inline, bullet, tasks] = document.content;
    expect(heading).toEqual({type: 'heading', attrs: {level: 2}, content: [{type: 'text', text: 'План приёмки груза на складе «Восток»'}]});
    const nodes = (inline as {content: {type: string; text?: string; marks?: {type: string; attrs?: unknown}[]; attrs?: unknown}[]}).content;
    expect(nodes.find((node) => node.text === 'Жирный')?.marks).toEqual([{type: 'strong'}]);
    expect(nodes.find((node) => node.text === ' курсив')?.marks).toEqual([{type: 'em'}]);
    expect(nodes.find((node) => node.text === ' опасная')?.marks).toBeUndefined();
    expect(nodes.find((node) => node.text === ' чужой цвет')?.marks).toBeUndefined();
    expect(nodes.find((node) => node.text === ' красный')?.marks).toEqual([{type: 'textColor', attrs: {color: '#bf2600'}}]);
    expect(nodes.find((node) => node.text === ' ссылка')?.marks).toEqual([{type: 'link', attrs: {href: 'https://taskcup.example/docs?q=%D1%81%D0%BA%D0%BB%D0%B0%D0%B4'}}]);
    expect(nodes.filter((node) => node.type === 'status')).toEqual([{type: 'status', attrs: {text: 'В работе', color: 'blue'}}]);
    expect(nodes.find((node) => node.type === 'mention')).toEqual({type: 'mention', attrs: {id: person}});
    expect(nodes.find((node) => node.type === 'mediaInline')).toEqual({type: 'mediaInline', attrs: {type: 'file', id: report}});
    expect(bullet).toMatchObject({content: [{content: [{type: 'paragraph'}, {type: 'orderedList', attrs: {order: 3}}]}]});
    expect(tasks).toEqual({type: 'taskList', content: [
      {type: 'taskItem', attrs: {localId: 'pr1Item', state: 'DONE'}, content: [{type: 'text', text: 'Сверить накладную'}]},
      {type: 'taskList', content: [{type: 'taskItem', attrs: {localId: 'pr2Item', state: 'TODO'}, content: [{type: 'text', text: 'Проверить пломбы'}]}]},
      {type: 'taskItem', attrs: {localId: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/) as unknown as string, state: 'TODO'}},
    ]});
    const types = document.content.map((node) => node.type);
    expect(types).toContain('rule');
    expect(types.at(-1)).toBe('mediaSingle');
    expect(document.content.find((node) => node.type === 'expand')).toEqual({
      type: 'expand', attrs: {title: 'Подробности'}, content: [{type: 'paragraph', content: [{type: 'text', text: 'Скрытый текст'}]}],
    });
    expect(document.content.at(-1)).toEqual({type: 'mediaSingle', attrs: {layout: 'center', width: 62.5}, content: [
      {type: 'media', attrs: {type: 'file', id: picture, alt: 'Схема склада', width: 800, height: 600}},
    ]});
    const codes = document.content.filter((node) => node.type === 'codeBlock');
    expect(codes).toEqual([
      {type: 'codeBlock', attrs: {language: 'typescript'}, content: [{type: 'text', text: 'const склад = "Восток";\nexport default склад;'}]},
      {type: 'codeBlock', content: [{type: 'text', text: '+++'}]},
    ]);
    const table = document.content.find((node) => node.type === 'table');
    expect(table).toMatchObject({content: [
      {content: [{type: 'tableHeader', attrs: {colwidth: [120], background: '#b3d4ff'}}, {type: 'tableHeader'}]},
      {content: [{type: 'tableCell', attrs: {colspan: 2}, content: [{type: 'expand', attrs: {title: 'В ячейке'}}]}]},
    ]});
  });

  it('returns an empty document for an editor holding only empty paragraphs', () => {
    expect(editorToDocument({type: 'doc', content: [paragraph(), paragraph()]})).toEqual({type: 'doc', version: 1, content: []});
  });

  it('accepts every palette colour, panel type, status colour and code language from shared', () => {
    const content: JSONContent[] = [
      paragraph(...documentTextColors.map((color) => text(color, [{type: 'textColor', attrs: {color}}]))),
      paragraph(...highlightColors.map((color) => text(color, [{type: 'backgroundColor', attrs: {color}}]))),
      paragraph(...statusColors.map((color) => ({type: 'status', attrs: {text: color, color, palette: documentPalette}}))),
      ...panelTypes.map((panelType) => ({type: 'panel', attrs: {panelType, palette: documentPalette}, content: [paragraph(text(panelType))]})),
      ...codeLanguages.map((language) => ({type: 'codeBlock', attrs: {language}, content: [text('x')]})),
    ];
    const document = editorToDocument({type: 'doc', content});
    expect(checkDocument(document)).toEqual({ok: true, document});
    expect(editorToDocument(PmNode.fromJSON(schema, documentToEditor(document)).toJSON())).toEqual(document);
    expect(document.content.filter((node) => node.type === 'codeBlock').map((node) => (node as {attrs?: {language?: string}}).attrs?.language))
      .toEqual([...codeLanguages]);
  });
});

describe('rich document to editor JSON', () => {
  const stored = editorToDocument(editorDocument);

  it('builds content that the editor schema accepts', () => {
    const json = documentToEditor(stored, {mentionName: () => 'Упомянутый Пользователь', mediaName: () => 'схема.png'});
    expect(() => PmNode.fromJSON(schema, json).check()).not.toThrow();
  });

  it('keeps a team mention and labels it by its mention key', () => {
    const team = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
    const document: RichDocument = {type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'mention', attrs: {id: team, kind: 'team'}}]}]};
    const json = documentToEditor(document, {mentionName: (key) => key === 'team:' + team ? 'Смена курьеров' : undefined});
    expect(json.content![0]!.content![0]).toEqual({type: 'mention', attrs: {id: team, kind: 'team', label: 'Смена курьеров'}});
    expect(() => PmNode.fromJSON(schema, json).check()).not.toThrow();
    expect(editorToDocument(json)).toEqual(document);
  });

  it('round-trips through the editor without losing anything', () => {
    expect(editorToDocument(documentToEditor(stored))).toEqual(stored);
  });

  it('nests sibling checklists under the previous item and puts cell expands into nested expands', () => {
    const json = documentToEditor(stored, {mentionName: (id) => id === person ? 'Упомянутый Пользователь' : undefined});
    const tasks = json.content!.find((node) => node.type === 'taskList')!;
    expect(tasks.content).toHaveLength(2);
    expect(tasks.content![0]!.content!.map((node) => node.type)).toEqual(['paragraph', 'taskList']);
    expect(JSON.stringify(json)).toContain('"type":"nestedExpand"');
    expect(JSON.stringify(json)).toContain('"label":"Упомянутый Пользователь"');
  });

  it('opens an empty document and old Markdown-derived lists that start with a code block', () => {
    const legacy: RichDocument = {type: 'doc', version: 1, content: [{type: 'bulletList', content: [
      {type: 'listItem', content: [{type: 'codeBlock', content: [{type: 'text', text: 'make up'}]}]},
    ]}]};
    for (const document of [{type: 'doc', version: 1, content: []} as RichDocument, legacy])
      expect(() => PmNode.fromJSON(schema, documentToEditor(document)).check()).not.toThrow();
  });
});

describe('link titles from old Markdown', () => {
  it('keep their title when a paragraph is added in the editor', () => {
    const legacy = markdownToDocument('[Условия приёмки](https://example.test/help "Редакция от 12 мая")');
    const json = documentToEditor(legacy);
    const edited = PmNode.fromJSON(schema, json).toJSON() as JSONContent;
    edited.content!.push(paragraph(text('Добавлена строка')));
    const saved = editorToDocument(edited);
    expect(checkDocument(saved).ok).toBe(true);
    expect(saved.content[0]).toEqual({type: 'paragraph', content: [{type: 'text', text: 'Условия приёмки', marks: [
      {type: 'link', attrs: {href: 'https://example.test/help', title: 'Редакция от 12 мая'}},
    ]}]});
    expect(saved.content[1]).toEqual({type: 'paragraph', content: [{type: 'text', text: 'Добавлена строка'}]});
  });

  it('drop empty titles and cut overlong ones to the document limit', () => {
    const mark = (title: unknown) => editorToDocument({type: 'doc', content: [paragraph(text('Склад', [{type: 'link', attrs: {href: 'https://example.test/', title}}]))]});
    expect(mark('')).toEqual(mark(null));
    expect((mark(null).content[0] as {content: {marks: unknown[]}[]}).content[0]!.marks).toEqual([{type: 'link', attrs: {href: 'https://example.test/'}}]);
    const long = mark('Регламент '.repeat(80));
    expect(checkDocument(long).ok).toBe(true);
  });
});
