import { describe, expect, test } from 'vitest';
import { checkDocument, documentToText, markdownToDocument } from '../src/modules/document/schemas';

const nestedLines = (size: number) => {
  let markdown = '';
  for (let line = 0; markdown.length < size; line++) markdown += ' '.repeat(64 * line) + '- '.repeat(32) + 'уровень ' + line + '\n';
  return markdown.slice(0, size) + '\nдно';
};

describe('Markdown reader stays bounded on hostile nesting', () => {
  test.each([
    ['32 lists opened on each deeper line, 20000 characters', nestedLines(20000)],
    ['32 lists opened on each deeper line, 200000 characters', nestedLines(200000)],
    ['20000 nested link labels', '['.repeat(20000) + 'дно'],
    ['6000 images inside links', '[!'.repeat(6000) + '[дно](https://x.example)' + '](https://y.example)'.repeat(6000)],
    ['unclosed code spans after brackets', '[``а``[б]: в\nдно``'.repeat(500)],
  ])('%s', (_name, markdown) => {
    const document = markdownToDocument(markdown);
    const check = checkDocument(document, {unbounded: true});
    expect(check.ok ? 'ok' : check.problem).toBe('ok');
    expect(documentToText(document)).toContain('дно');
  });

  test('a code span after an unclosed bracket is still code', () => {
    expect(markdownToDocument('[``а``[б]: в\nг``').content).toEqual([{type: 'paragraph', content: [
      {type: 'text', text: '['}, {type: 'text', text: 'а', marks: [{type: 'code'}]}, {type: 'text', text: '[б]: в'}, {type: 'hardBreak'}, {type: 'text', text: 'г``'},
    ]}]);
  });
});
