import {getSchema} from '@tiptap/core';
import {EditorState, TextSelection} from '@tiptap/pm/state';
import {parseMarkup, type DocBlock, type RichDocument} from '@taskcup/shared';
import {expect, it} from 'vitest';
import {randomDocuments} from '../../../../../packages/shared/test/random-documents';
import {documentReader, documentToEditor} from './convert';
import {markupTransaction} from './markup-insertion';
import {schemaExtensions} from './schema';

const fragment = (text: string) => {
  const parsed = parseMarkup(text);
  if (!parsed.ok) throw Error(parsed.problem.message);
  return parsed.document;
};
const paragraph = (text: string): DocBlock => ({type: 'paragraph', content: [{type: 'text', text}]});

it('preserves the exact document on both sides of a Markdown insertion in 2,000 random documents', () => {
  const seed = Math.floor(Math.random() * 2 ** 32);
  const next = randomDocuments(seed);
  const schema = getSchema(schemaExtensions());
  for (let sample = 0; sample < 2000; sample++) {
    const before = next();
    const index = sample % (before.content.length + 1);
    const left = 'Приёмка ' + sample + ' — ';
    const right = 'сверено ' + sample;
    const source: RichDocument = {...before, content: [
      ...before.content.slice(0, index), paragraph(left + right), ...before.content.slice(index),
    ]};
    const doc = schema.nodeFromJSON(documentToEditor(source));
    const read = documentReader(doc, source);
    const pos = source.content.slice(0, index).reduce((count, _, item) => count + doc.child(item).nodeSize, 1) + left.length;
    const state = EditorState.create({doc, selection: TextSelection.create(doc, pos)});
    const block = sample % 2 === 0;
    const inserted = fragment(block ? '~~~sql\nSELECT ' + sample + '\n~~~\n\nСклад' : '**Документ ' + sample + '**');
    const tr = markupTransaction(state, inserted);
    const context = 'seed=' + seed + ' sample=' + sample;
    expect(tr, context).toBeDefined();
    const replacement = block
      ? [paragraph(left), ...inserted.content, paragraph(right)]
      : [{type: 'paragraph', content: [
        {type: 'text', text: left}, ...(inserted.content[0] as Extract<DocBlock, {type: 'paragraph'}>).content!,
        {type: 'text', text: right},
      ]}];
    const expected = [...before.content.slice(0, index), ...replacement, ...before.content.slice(index)];
    expect(read(tr!.doc).content, context).toEqual(expected);
  }
});

it('adds text without replacing a nonempty selection', () => {
  const stored: RichDocument = {type: 'doc', version: 1, content: [paragraph('Опись на складе')]};
  const schema = getSchema(schemaExtensions());
  const doc = schema.nodeFromJSON(documentToEditor(stored));
  const state = EditorState.create({doc, selection: TextSelection.create(doc, 1, 6)});
  const tr = markupTransaction(state, fragment('**готова**'));
  expect(tr?.doc.textContent).toBe('Описьготова на складе');
});
