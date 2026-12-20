import { describe, expect, it } from 'vitest';
import { documentReferences, documentToMarkdown, documentToText, markdownInventory, markdownPictures, markdownToDocument, parseMarkup } from '../src/modules/document/schemas';

// What a tracker shows for its own text and no longer shows after Taskcup has read and written that text.
function lost(source: string) {
  const parsed = parseMarkup(source, 'markdown');
  if (!parsed.ok) throw new Error(parsed.problem.message);
  return markdownInventory(source).missingIn(markdownInventory(documentToMarkdown(parsed.document, {typed: true}))).sort();
}

const ordinary: [string, string][] = [
  ['headings and emphasis', '# Release\n\nSetext\n------\n\n**Goal:** ship _on time_, ***really***.\n\n***\n'],
  ['nested lists', '- one\n  - two\n    1. three\n    2. four\n- five\n\n3. six\n4. seven\n\n* loose\n\n* items\n'],
  ['code', 'Run `make test`:\n\n```ts\nconst a = 1;\n```\n\n```\nplain | text\n```\n\n    indented\n'],
  ['quotes', '> first\n> second\n\n> another\n'],
  ['links', 'See [the **spec**](https://docs.example/spec "Spec"), <https://status.example>, [guide][1] and https://plain.example/a_b_c.\n\n[1]: https://docs.example/guide\n'],
  ['line breaks', 'first  \nsecond\\\nthird\nfourth\n'],
  ['checklist', '- [ ] check the pallets\n- [x] print the labels\n'],
  ['a mixed checklist', '- [ ] task\n- plain\n'],
  ['punctuation', 'Cost is 5 < 6 & 7 > 2, *not* 3 * 4 * 5; C:\\temp\\new_file_name, [bug] fix, snake_case_name, 1) one, #12, @user.\n'],
  ['a table', 'Parts:\n| Part | Count |\n| :-- | --- |\n| **A_b** | `1` |\n| C<br>D | 2 |\n'],
  ['a bar inside a cell', '| Part | Count |\n| --- | --- |\n| A \\| B | 1 |'],
  ['a table without outer bars', 'Part | Count\n--- | ---\nA | 1\n'],
  ['struck text and breaks of HTML', 'costs ~~10~~ 12<br>one<br/>two\n'],
  ['entities', '&copy; 2026 &lt;div&gt; &amp;amp;\n'],
];
const lossy: [string, string, string[]][] = [
  ['an outside picture', 'Before ![plan](https://files.example/plan.png) after', ['image']],
  ['a picture link', '[![build](https://ci.example/badge.svg)](https://ci.example)', ['image']],
  ['a diagram', '```mermaid\ngraph TD\n```', ['drawn:mermaid']],
  ['HTML', '<details><summary>Log</summary>\n\ntext\n\n</details>', ['html:details', 'html:summary']],
  ['a hidden comment', 'Text\n\n<!-- keep this line -->', ['html:!--']],
  ['an HTML picture', '<img src="https://files.example/plan.png" width="200">', ['html:img']],
  ['a footnote', 'Text[^1]\n\n[^1]: Note', ['footnote', 'link:https://taskcup.invalid/Note']],
  ['a quote inside a quote', '> first\n>\n> > nested', ['quote']],
  ['emphasis inside a word', 'v*1*st', ['em']],
  ['an alert', '> [!WARNING]\n> Hot', ['alert']],
  ['a table of contents', '[[_TOC_]]\n\n# One', ['wiki-link']],
];

describe('markup a tracker loses when Taskcup writes its text back', () => {
  it.each(ordinary)('nothing from %s', (_name, source) => expect(lost(source)).toEqual([]));
  it.each(lossy)('%s', (_name, source, kinds) => expect(lost(source)).toEqual(kinds));
});

describe('Markdown a document keeps as text', () => {
  const written = (source: string, typed = true) => documentToMarkdown(markdownToDocument(source), {typed});
  it('is written as typed for a source and escaped elsewhere', () => {
    const table = 'Parts:\n| A | B |\n| --- | --- |\n| 1 | 2 |';
    expect(written(table)).toBe(table);
    expect(written(table, false)).toBe(table.replaceAll('\n', '\\\n'));
    expect(written('- [ ] a\n- [x] b')).toBe('- [ ] a\n- [x] b');
  });
  it.each([
    '| Part \\| serial | Limit |\n| --- | ---: |\n| A \\| 1 | 2 |', '| `a \\| b` | Limit |\n| --- | --- |\n| `x \\| y` \\| z | 2 |', 'Part \\| serial | Limit\n--- | ---\nA | 2',
  ])('keeps the bars inside the cells of %j', (table) => expect(written(table)).toBe(table));
  it('reads an escaped bar outside a table as a bar', () => expect(documentToText(markdownToDocument('Part \\| serial')).trim()).toBe('Part | serial'));
  it.each([
    ['rows of another width', 'A | B\n--- | --- | ---\n1 | 2'],
    ['bars without dashes', '| A |\n| B |'],
    ['a path at the end of a line', 'C:\\temp\\\nnext'],
  ])('is no table: %s', (_name, source) => expect(written(source)).toBe(written(source, false)));
});

describe('the pictures a text shows', () => {
  const address = 'https://files.example/plan.png';
  it.each([
    ['in a sentence', 'See ![plan](' + address + ' "Plan") here', [address]],
    ['in a link', '[![plan](' + address + ')](https://docs.example)', [address]],
    ['with its address below the text', '![plan][scan] and ![scan]\n\n[scan]: ' + address, [address, address]],
    ['in a table', '| a |\n| --- |\n| ![plan](' + address + ') |', [address]],
    ['in code', '`![plan](' + address + ')`\n\n```\n![plan](' + address + ')\n```\n\n    ![plan](' + address + ')', []],
    ['with a size', '![plan](' + address + ' =400x)', [address]],
    ['escaped', '\\![plan](' + address + ')', []],
  ])('%s', (_name, source, pictures) => expect(markdownPictures(source)).toEqual(pictures));
});

describe('a Markdown text whose files a tracker names in its own way', () => {
  const id = '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b';
  const address = (url: string, picture?: {alt: string}) =>
    url === 'plan.png' ? '/api/issues/WH-1/attachments/' + id : picture ? {text: picture.alt || url} : url;
  const read = (source: string) => documentToMarkdown(markdownToDocument(source, {pictureSizes: true, address}));
  it.each([
    ['a picture without a file', 'See ![lost](lost.png) here', 'See lost here'],
    ['a link to a file', '[plan](plan.png)', '[plan](/api/issues/WH-1/attachments/' + id + ')'],
    ['code', '`![plan](plan.png =400x)`', '`![plan](plan.png =400x)`'],
  ])('%s', (_name, source, expected) => expect(read(source).trim()).toBe(expected));
  it.each(['![plan](plan.png =400x)', '![plan](plan.png){width=70%}', '[![plan](plan.png =400x)](https://docs.example)'])('shows the file of %s', (source) => {
    const document = markdownToDocument(source, {pictureSizes: true, address});
    expect([documentReferences(document).mediaIds, documentToText(document).replace('plan', '').trim()]).toEqual([[id], '']);
  });
  it('keeps the sizes of Taskcup text as it is written', () =>
    expect(documentToText(markdownToDocument('![plan](https://files.example/plan.png =400x)'))).toContain('=400x'));
});
