import { describe, expect, test } from 'vitest';
import { addedMentionIds } from '../src/modules/notification/mentions';
import {
  checkDocument, documentLimits, documentToHtml, documentToMarkdown, documentToText, markdownToDocument,
  type DocBlock, type RichDocument,
} from '../src/modules/document/schemas';
import {
  assertSafeHtml, attachment, corpus, depthOf, file, flat, manager, member, mentionName, missing, pick, random,
  renderedText, legacyMarkdownHtml,
} from './document-markdown-support';

const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => content.length ? {type: 'paragraph', content} : {type: 'paragraph'};
const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};
const br = {type: 'hardBreak'};
const strong = {type: 'strong'};
const em = {type: 'em'};
const code = {type: 'code'};
const link = (href: string, title?: string) => ({type: 'link', attrs: title ? {href, title} : {href}});
const mention = (id: string) => ({type: 'mention', attrs: {id}});
const bullets = (...items: unknown[][]) => ({type: 'bulletList', content: items.map((content) => ({type: 'listItem', content}))});
const media = (id: string, alt?: string) => ({type: 'mediaSingle', content: [{type: 'media', attrs: alt ? {type: 'file', id, alt} : {type: 'file', id}}]});
const convert = (markdown: string) => markdownToDocument(markdown) as unknown;

function mentionIds(document: RichDocument) {
  const ids = new Set<string>();
  const stack: {type: string; attrs?: {id?: string}; content?: unknown[]}[] = [document];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === 'mention') ids.add(node.attrs!.id!);
    stack.push(...(node.content ?? []) as typeof stack);
  }
  return [...ids].sort();
}

function expectValid(document: RichDocument, unbounded = false) {
  const result = checkDocument(document, {unbounded});
  expect(result.ok ? 'ok' : result.problem).toBe('ok');
  expect(result.ok && result.document).toEqual(document);
}

describe('legacy Markdown reads without losses', () => {
  test('the corpus has at least forty realistic descriptions', () => expect(corpus.length).toBeGreaterThanOrEqual(40));
  test.each(corpus)('%s: valid document with the text react-markdown showed', (_name, markdown) => {
    const document = markdownToDocument(markdown);
    expectValid(document);
    expect(flat(documentToText(document, {mentionName}))).toBe(flat(renderedText(legacyMarkdownHtml(markdown))));
  });
});

describe('Markdown constructs', () => {
  test('ATX and Setext headings, soft and hard breaks', () => {
    expect(convert('# Один\n\nДва\n===\n\nТри\n---\n\n###### Шесть ##')).toEqual(doc(
      {type: 'heading', attrs: {level: 1}, content: [text('Один')]},
      {type: 'heading', attrs: {level: 1}, content: [text('Два')]},
      {type: 'heading', attrs: {level: 2}, content: [text('Три')]},
      {type: 'heading', attrs: {level: 6}, content: [text('Шесть')]},
    ));
    expect(convert('Отправитель\nкладовщик  \nтел.\\\n+7')).toEqual(doc(p(text('Отправитель'), br, text('кладовщик'), br, text('тел.'), br, text('+7'))));
  });
  test('emphasis and strong in any combination, inline code keeps only links', () => {
    expect(convert('***а*** **_б_** *__в__* **ж *к* ж** [**`к`**](https://e.example)')).toEqual(doc(p(
      text('а', [strong, em]), text(' '), text('б', [strong, em]), text(' '), text('в', [strong, em]), text(' '),
      text('ж ', [strong]), text('к', [strong, em]), text(' ж', [strong]), text(' '), text('к', [link('https://e.example/'), code]),
    )));
  });
  test('fenced code keeps known languages through aliases, indented code has none', () => {
    const languages = ['js', 'ts', 'sh', 'py', 'yml', 'html', 'TypeScript', 'c++', 'golang', 'rb', 'kt', 'cs', 'brainfuck', ''];
    expect(languages.map((language) => {
      const block = markdownToDocument('```' + language + ' extra\nx\n```').content[0] as Extract<DocBlock, {type: 'codeBlock'}>;
      return block.attrs?.language ?? null;
    })).toEqual(['javascript', 'typescript', 'bash', 'python', 'yaml', 'xml', 'typescript', 'cpp', 'go', 'ruby', 'kotlin', 'csharp', null, null]);
    expect(convert('    SELECT 1;\n    -- конец\n\n```\n```')).toEqual(doc(
      {type: 'codeBlock', content: [text('SELECT 1;\n-- конец')]}, {type: 'codeBlock'},
    ));
  });
  test('nested quotes are lifted into one quote, nothing is lost', () => {
    expect(convert('> письмо\n>> ответ\n>>> ещё\n\n> ---\n> # итог')).toEqual(doc(
      {type: 'blockquote', content: [p(text('письмо')), p(text('ответ')), p(text('ещё'))]},
      {type: 'blockquote', content: [{type: 'heading', attrs: {level: 1}, content: [text('итог')]}]},
    ));
  });
  test('lists keep start, nesting and items whose content the schema puts elsewhere', () => {
    expect(convert('3. а\n4. б\n   - в\n\n     в2\n\n- # г\n- > д\n- ***\n-\n- - е')).toEqual(doc(
      {type: 'orderedList', attrs: {order: 3}, content: [
        {type: 'listItem', content: [p(text('а'))]},
        {type: 'listItem', content: [p(text('б')), bullets([p(text('в')), p(text('в2'))])]},
      ]},
      bullets([p(text('г'))], [p(text('д'))], [p()], [p()], [p(), bullets([p(text('е'))])]),
    ));
    expect(convert('1) а\n2) б')).toEqual(doc({type: 'orderedList', content: [{type: 'listItem', content: [p(text('а'))]}, {type: 'listItem', content: [p(text('б'))]}]}));
  });
  test('links: inline, reference with the first definition winning, autolinks; unsafe ones stay text', () => {
    expect(convert('[а](https://a.example "Т") [б][x] [в][] <https://c.example> <ops@example.com> [г](javascript:alert(1)) <javascript:alert(1)>\n\n[x]: https://b.example\n[X]: https://evil.example\n[в]: /browse/SHIP-1')).toEqual(doc(p(
      text('а', [link('https://a.example/', 'Т')]), text(' '), text('б', [link('https://b.example/')]), text(' '),
      text('в', [link('/browse/SHIP-1')]), text(' '), text('https://c.example', [link('https://c.example/')]), text(' '),
      text('ops@example.com', [link('mailto:ops@example.com')]), text(' г javascript:alert(1)'),
    )));
  });
  test('external images become links with alt text, attachment images become media', () => {
    expect(convert('Карта ![склад](https://maps.example/s.png) и ![](https://cdn.example/x.png) ![x](data:image/png;base64,AA==)')).toEqual(doc(p(
      text('Карта '), text('склад', [link('https://maps.example/s.png')]), text(' и '),
      text('https://cdn.example/x.png', [link('https://cdn.example/x.png')]), text(' x'),
    )));
    expect(convert('До ![фото](' + file + ') после\n\n![](' + file.toUpperCase().replace('/API/ISSUES/SHIP-12/ATTACHMENTS/', '/api/issues/SHIP-12/attachments/') + ')')).toEqual(doc(
      p(text('До')), media(attachment, 'фото'), p(text('после')), media(attachment),
    ));
    expect(convert('- ![схема](' + file + ')')).toEqual(doc(bullets([media(attachment, 'схема')])));
  });
  test('raw HTML stays visible text, entities and escapes are decoded', () => {
    expect(convert('<div>\n<b>x</b>\n</div>\n\nа <i>б</i> &amp; &copy; &#x41; &nosuch; \\* \\_ \\@')).toEqual(doc(
      p(text('<div>'), br, text('<b>x</b>'), br, text('</div>')),
      p(text('а <i>б</i> & © A &nosuch; * _ @')),
    ));
  });
  test('legacy Markdown task syntax and strikethrough stay literal like CommonMark showed them', () => {
    expect(convert('- [ ] плёнка\n\n~~пятница~~')).toEqual(doc(bullets([p(text('[ ] плёнка'))]), p(text('~~пятница~~'))));
  });
  test('control characters and broken surrogates are replaced, never rejected', () => {
    const document = markdownToDocument('а\u0001б\u0000в \ud800 `г\u0007` \n```\nд\u001b\n```');
    expectValid(document);
    expect(documentToText(document)).toBe('а�б�в � г�\nд�');
  });
});

describe('mentions follow mentionRanges exactly', () => {
  test('mentions only in text, not in code, links, images or after an escape', () => {
    const source = '@[' + member + '] **@[' + manager.toUpperCase() + ']** `@[' + missing + ']` [@[' + missing + ']](https://x.example)'
      + ' ![@[' + missing + ']](https://x.example/i.png) \\@[' + missing + '] @\\[' + missing + '] &#64;[' + missing + '] \\\\@[' + manager + ']';
    const document = markdownToDocument(source);
    expect(mentionIds(document)).toEqual([manager, member].sort());
    expect((document.content[0] as {content: unknown[]}).content.slice(0, 3)).toEqual([mention(member), text(' '), mention(manager)]);
  });
  test('property: the mention set equals addedMentionIds on random Markdown', () => {
    const next = random(20261128);
    const ids = [member, manager, missing];
    const pieces = [
      (id: string) => '@[' + id + ']', (id: string) => '\\@[' + id + ']', (id: string) => '\\\\@[' + id + ']',
      (id: string) => '`@[' + id + ']`', (id: string) => '[x @[' + id + ']](https://a.example)', (id: string) => '**@[' + id + ']**',
      (id: string) => '&#64;[' + id + ']', (id: string) => '@&#91;' + id + ']', (id: string) => '> @[' + id + ']\n', (id: string) => '- @[' + id + ']\n',
      (id: string) => '\n    @[' + id + ']\n', (id: string) => '\n```\n@[' + id + ']\n```\n', (id: string) => '<b>@[' + id + ']</b>',
      (id: string) => '<span title="@[' + id + ']">', (id: string) => '[@[' + id + ']]', (id: string) => '[@[' + id + ']][r]\n\n[r]: https://r.example\n',
      (id: string) => '![@[' + id + ']](https://i.example)', (id: string) => '# @[' + id + ']\n', (id: string) => '_@[' + id + ']_',
      (id: string) => '@[' + id.toUpperCase() + ']', (id: string) => '@@[' + id + ']@', (id: string) => '<https://a.example/@[' + id + ']>',
      () => ' ', () => '\n', () => '\n\n', () => '*', () => '_', () => '\\', () => '`', () => '[', () => ']', () => 'текст', () => '> ', () => '- ',
    ];
    for (let round = 0; round < 600; round++) {
      let markdown = '';
      const count = 1 + Math.floor(next() * 12);
      for (let index = 0; index < count; index++) markdown += pick(next, pieces)(pick(next, ids));
      expect(mentionIds(markdownToDocument(markdown)), JSON.stringify(markdown)).toEqual(addedMentionIds(markdown).sort());
    }
  });
});

describe('structure is always valid', () => {
  test('property: random Markdown always gives a valid, already normalised document', () => {
    const next = random(42);
    const alphabet = ['*', '_', '`', '[', ']', '(', ')', '!', '<', '>', '#', '-', '+', '1.', '2)', '=', '|', '\\', '&amp;', '&#0;', '\n', '\n\n',
      '    ', '\t', ' ', 'а', 'b', '@[' + member + ']', 'https://x.example', 'javascript:x', '```', '~~~', '---', '\u0003', '<div>', '[r]: /x\n'];
    for (let round = 0; round < 800; round++) {
      let markdown = '';
      const length = Math.floor(next() * 60);
      for (let index = 0; index < length; index++) markdown += pick(next, alphabet);
      const document = markdownToDocument(markdown);
      const result = checkDocument(document);
      expect(result.ok ? result.document : result.problem, JSON.stringify(markdown)).toEqual(document);
    }
  });
  test.each([
    ['5000 nested quotes', '> '.repeat(5000) + 'дно'],
    ['5000 nested bullet lists', '- '.repeat(5000) + 'дно'],
    ['5000 nested ordered lists', '1. '.repeat(5000) + 'дно'],
    ['2500 quote and list pairs', '> - '.repeat(2500) + 'дно'],
    ['indented nesting on every line', Array.from({length: 140}, (_, level) => '  '.repeat(level) + '- уровень ' + level).join('\n') + '\n' + '  '.repeat(140) + 'дно'],
    ['deep emphasis', '*'.repeat(3000) + 'дно' + '*'.repeat(3000)],
  ])('%s: no stack overflow, text kept, depth within the limit', (_name, markdown) => {
    const document = markdownToDocument(markdown);
    expectValid(document);
    expect(depthOf(document)).toBeLessThanOrEqual(documentLimits.maxDepth);
    expect(documentToText(document)).toContain('дно');
  });
  test('a large old text past the editor limits is still structurally valid', () => {
    const markdown = Array.from({length: 6000}, (_, index) => index % 2 ? '*а*' : 'б').join('\n');
    expect(markdown.length).toBeLessThanOrEqual(20000);
    const document = markdownToDocument(markdown);
    expect(checkDocument(document)).toMatchObject({ok: false, problem: {code: 'DOCUMENT_TOO_LARGE'}});
    expectValid(document, true);
  });
  test('20000 characters convert in under 30 ms (median)', () => {
    const block = '## Поставка №17\n\nПринять **паллеты** от _условного поставщика_, сверить `накладную` с [актом](https://docs.example.com/act) и сообщить @[' + member + '].\n'
      + 'Вторая строка абзаца.\n\n- пункт один\n- пункт два\n  1. вложенный\n\n> Цитата из письма поставщика\n\n```ts\nconst total = items.reduce((sum, item) => sum + item.qty, 0);\n```\n\n';
    const markdown = block.repeat(Math.ceil(20000 / block.length)).slice(0, 20000);
    for (let warm = 0; warm < 5; warm++) markdownToDocument(markdown);
    const times = Array.from({length: 21}, () => {
      const started = performance.now();
      markdownToDocument(markdown);
      return performance.now() - started;
    }).sort((a, b) => a - b);
    expect(times[10]).toBeLessThan(30);
  });
});

describe('round trip with documentToMarkdown', () => {
  test('a document expressible in CommonMark survives Markdown and back', () => {
    const original = doc(
      {type: 'heading', attrs: {level: 2}, content: [text('План *не* жирный_ #1')]},
      p(text('Привет, '), mention(member), text(' — '), text('важно', [strong]), text(', '), text('тихо', [em]), text(', '),
        text('сайт', [link('https://example.com/%D0%BF')]), text(', '), text('a`b', [code]), br, text('1. не список <b> & \\ [x] ! @[') ),
      bullets([p(text('один'))], [p(text('два')), p(text('пояснение')), {type: 'orderedList', attrs: {order: 7}, content: [{type: 'listItem', content: [p(text('семь'))]}]}]),
      p(text('Срочно!'), text('регламент', [link('https://wiki.example.com/r')]), text(' и ![x]')),
      {type: 'blockquote', content: [p(text('цитата'))]},
      {type: 'codeBlock', attrs: {language: 'sql'}, content: [text('SELECT 1;\n```\nвнутри')]},
      {type: 'rule'},
      media(attachment, 'схема.png'),
    ) as RichDocument;
    expectValid(original);
    const markdown = documentToMarkdown(original, {media: (id) => ({name: 'схема.png', url: '/api/issues/SHIP-12/attachments/' + id})});
    expect(markdownToDocument(markdown)).toEqual(original);
  });
});

const xss: [string, string][] = [
  ['javascript: link', '[x](javascript:alert(1))'],
  ['upper case scheme', '[x](JAVASCRIPT:alert(1))'],
  ['entity encoded scheme', '[x](&#106;avascript:alert(1))'],
  ['entity tab inside scheme', '[x](java&#x09;script:alert(1))'],
  ['entity colon', '[x](javascript&colon;alert(1))'],
  ['data: image', '![x](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+)'],
  ['data: link', '[x](data:text/html,<script>alert(1)</script>)'],
  ['vbscript: link', '[x](vbscript:msgbox(1))'],
  ['reference to javascript:', '[x][r]\n\n[r]: javascript:alert(1)'],
  ['autolink javascript:', '<javascript:alert(1)>'],
  ['protocol-relative', '[x](//evil.example)'],
  ['backslash host', '[x](/\\evil.example)'],
  ['fullwidth scheme', '[x](ｊａｖａｓｃｒｉｐｔ:alert(1))'],
  ['zero width in scheme', '[x](java​script:alert(1))'],
  ['bidi override', '[x](https://example.com/‮gpj.exe)'],
  ['quote breaking out', '[x](https://example.com/"onmouseover="alert(1))'],
  ['title breaking out', '[x](https://example.com "\\" onmouseover=\\"alert(1)")'],
  ['raw script', '<script>alert(1)</script>'],
  ['raw img onerror', 'текст <img src=x onerror=alert(1)> текст'],
  ['raw anchor', '<a href="javascript:alert(1)">x</a>'],
  ['nested marks around a bad link', '***[_x_](javascript:alert(1))***'],
  ['image inside bad link', '[![a](https://x.example/i.png)](javascript:alert(1))'],
  ['svg in alt', '![<svg onload=alert(1)>](' + file + ')'],
  ['code fence language markup', '```"><script>alert(1)</script>\nx\n```'],
];

describe('Markdown XSS vectors', () => {
  test('there are at least fifteen vectors', () => expect(xss.length).toBeGreaterThanOrEqual(15));
  test.each(xss)('%s', (_name, markdown) => {
    const document = markdownToDocument(markdown);
    expectValid(document);
    const media = {media: (id: string) => ({url: '/api/issues/SHIP-12/attachments/' + id, name: 'файл.png'})};
    assertSafeHtml(documentToHtml(document, media));
    assertSafeHtml(documentToHtml(document, {...media, mail: true}));
  });
});

test('quote and list markers inside fenced and indented code remain literal', () => {
  const literal = '> '.repeat(36) + 'Ответ по накладной';
  const list = '- '.repeat(36) + 'следующая строка';
  for (const source of [
    '~~~text\n' + literal + '\n' + list + '\n~~~',
    '    ' + literal + '\n    ' + list,
    '> ```text\n> ' + literal + '\n> ' + list + '\n> ```',
  ]) {
    expect(documentToText(markdownToDocument(source))).toBe(literal + '\n' + list);
  }
});

test('user Markdown treats an HTML block as ordinary text and parses the following Markdown inline', () => {
  const result = markdownToDocument('<div>\n*Пломба*\n</div>');
  expect(documentToHtml(result)).toContain('&lt;div&gt;');
  expect(documentToHtml(result)).toContain('<em>Пломба</em>');
});
