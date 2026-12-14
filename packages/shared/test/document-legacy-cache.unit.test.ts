import { expect, test } from 'vitest';
import { markdownToDocument, readLegacyMarkdown } from '../src/modules/document/schemas';

test('legacy Markdown is parsed once per text and the cache stays bounded', () => {
  const hostile = '@[6f1c2b8e-3d4a-4b5c-9d6e-7f8091a2b3c4] ' + '*'.repeat(3000) + 'груз' + '*'.repeat(3000);
  const first = readLegacyMarkdown(hostile);
  expect(first).toEqual(markdownToDocument(hostile));
  const start = performance.now();
  for (let index = 0; index < 200; index++) expect(readLegacyMarkdown(hostile)).toBe(first);
  expect(performance.now() - start).toBeLessThan(20);
  for (let index = 0; index < 3000; index++) readLegacyMarkdown('Описание поставки №' + index);
  expect(readLegacyMarkdown(hostile)).not.toBe(first);
});
