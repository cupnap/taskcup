import { expect, it } from 'vitest';
import { createIssueSchema, documentLimits, parseMarkup, updateIssueCommentSchema, updateIssueSchema } from '../src';
import { randomDocuments } from './random-documents';

it('2,000 randomly composed rich documents survive the JSON API without changing structure', () => {
  const generate = randomDocuments();
  const seen = new Set<string>();
  const seenMarks = new Set<string>();
  const markCombinations = new Set<string>();
  let depth = 0;
  const visit = (node: unknown, level: number) => {
    const value = node as {type: string; content?: unknown[]; marks?: {type: string}[]};
    seen.add(value.type);
    depth = Math.max(depth, level);
    if (value.marks) {
      value.marks.forEach(({type}) => seenMarks.add(type));
      if (value.marks.length > 1) markCombinations.add(value.marks.map(({type}) => type).join(','));
    }
    for (const child of value.content ?? []) visit(child, level + 1);
  };
  for (let index = 0; index < 2000; index++) {
    const description = generate();
    const json = JSON.stringify(description);
    expect(createIssueSchema.parse({title: 'Приёмка №' + index, description: JSON.parse(json)}).description).toEqual(description);
    expect(updateIssueSchema.parse({description: JSON.parse(json), descriptionVersion: 3}).description).toEqual(description);
    expect(updateIssueCommentSchema.parse({body: JSON.parse(json), version: 11}).body).toEqual(description);
    visit(description, 0);
  }
  expect([...seen].sort()).toEqual([
    'blockquote', 'bulletList', 'codeBlock', 'date', 'doc', 'emoji', 'expand', 'hardBreak', 'heading', 'listItem',
    'media', 'mediaInline', 'mediaSingle', 'mention', 'orderedList', 'panel', 'paragraph', 'rule', 'status', 'table',
    'tableCell', 'tableHeader', 'tableRow', 'taskItem', 'taskList', 'text',
  ]);
  expect([...seenMarks].sort()).toEqual(['backgroundColor', 'code', 'em', 'link', 'strike', 'strong', 'subsup', 'textColor', 'underline']);
  expect(markCombinations.size).toBeGreaterThan(50);
  expect(depth).toBe(documentLimits.maxDepth);
});

it('both markup formats let their code parser close an unfinished block at the fragment boundary', () => {
  for (const source of ['```sql\nSELECT 42', '{code:sql}\nSELECT 42']) {
    expect(parseMarkup(source)).toEqual({ok: true, document: {
      type: 'doc', version: 1, content: [{type: 'codeBlock', attrs: {language: 'sql'}, content: [{type: 'text', text: 'SELECT 42'}]}],
    }});
  }
});

it('imports arbitrary lines as markup and gives newly inserted checklist items unique IDs', () => {
  const fragment = '- [ ] Сверить поддоны\n- [x] Подписать накладную';
  const first = parseMarkup(fragment);
  const second = parseMarkup(fragment);
  expect(first).toMatchObject({ok: true, document: {content: [{type: 'taskList', content: [
    {type: 'taskItem', attrs: {state: 'TODO'}}, {type: 'taskItem', attrs: {state: 'DONE'}},
  ]}]}});
  expect(second).not.toEqual(first);
});
