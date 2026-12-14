import { describe, expect, test } from 'vitest';
import {
  checkDocument, documentLimits, documentToHtml, documentToText, documentToWiki, looksLikeWiki, textColors, wikiToDocument,
  type RichDocument,
} from '../src/modules/document/schemas';
import { assertSafeHtml, attachment, depthOf, member, pick, random } from './document-markdown-support';

const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => content.length ? {type: 'paragraph', content} : {type: 'paragraph'};
const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};
const br = {type: 'hardBreak'};
const strong = {type: 'strong'};
const em = {type: 'em'};
const link = (href: string, title?: string) => ({type: 'link', attrs: title ? {href, title} : {href}});
const item = (...content: unknown[]) => ({type: 'listItem', content});
const bullets = (...items: unknown[]) => ({type: 'bulletList', content: items});
const numbers = (...items: unknown[]) => ({type: 'orderedList', content: items});
const emoji = (shortName: string, value: string) => ({type: 'emoji', attrs: {shortName, text: value}});
const panel = (panelType: string, ...content: unknown[]) => ({type: 'panel', attrs: {panelType}, content});
const cell = (type: 'tableCell' | 'tableHeader', ...content: unknown[]) => ({type, content: content.length ? content : [p()]});
const wiki = (source: string) => wikiToDocument(source) as unknown;

function expectValid(document: RichDocument, unbounded = false) {
  const result = checkDocument(document, {unbounded});
  expect(result.ok ? 'ok' : result.problem).toBe('ok');
  expect(result.ok && result.document).toEqual(document);
}

describe('wiki markup to document', () => {
  test('headings, paragraphs, line breaks and rules', () => {
    expect(wiki('h1. Отгрузка\nh6. Мелко\n\nСтрока один\nстрока два\\\\три\n----\nПосле')).toEqual(doc(
      {type: 'heading', attrs: {level: 1}, content: [text('Отгрузка')]},
      {type: 'heading', attrs: {level: 6}, content: [text('Мелко')]},
      p(text('Строка один'), br, text('строка два'), br, text('три')),
      {type: 'rule'},
      p(text('После')),
    ));
  });
  test('inline marks in Jira boundaries, including braces inside words', () => {
    expect(wiki('*жирный* _курсив_ -зачёркнутый- +подчёркнутый+ x^2^ H~2~O {{моно код}} ??цитата?? *_оба_* за{*}пись{*}')).toEqual(doc(p(
      text('жирный', [strong]), text(' '), text('курсив', [em]), text(' '), text('зачёркнутый', [{type: 'strike'}]), text(' '),
      text('подчёркнутый', [{type: 'underline'}]), text(' x'), text('2', [{type: 'subsup', attrs: {type: 'sup'}}]), text(' H'),
      text('2', [{type: 'subsup', attrs: {type: 'sub'}}]), text('O '), text('моно код', [{type: 'code'}]), text(' '), text('цитата', [em]),
      text(' '), text('оба', [strong, em]), text(' за'), text('пись', [strong]),
    )));
  });
  test('ordinary punctuation is not markup', () => {
    expect(wiki('из-за 2026-12-01, a - b, 2*3*4, snake_case_name, C++ и +7 900, x^2, ~/путь, "*", ?? нет')).toEqual(doc(p(
      text('из-за 2026-12-01, a - b, 2*3*4, snake_case_name, C++ и +7 900, x^2, ~/путь, "*", ?? нет'),
    )));
  });
  test('links, issue keys, mentions, attachments and images', () => {
    expect(wiki('[Регламент|https://wiki.example.com/r|Открыть] [https://example.com] [mailto:ops@example.com] [#раздел] [SHIP-12] '
      + '[~accountid:' + member.toUpperCase() + '] [~ivanov] [^' + attachment + '] [^акт.pdf] !схема.png! !https://cdn.example/x.png|thumbnail! '
      + 'см. https://status.example.com/42.')).toEqual(doc(p(
      text('Регламент', [link('https://wiki.example.com/r', 'Открыть')]), text(' '),
      text('https://example.com', [link('https://example.com/')]), text(' '),
      text('mailto:ops@example.com', [link('mailto:ops@example.com')]), text(' '), text('#раздел', [link('#раздел')]), text(' '),
      text('SHIP-12', [link('/browse/SHIP-12')]), text(' '), {type: 'mention', attrs: {id: member}}, text(' @ivanov '),
      {type: 'mediaInline', attrs: {type: 'file', id: attachment}}, text(' акт.pdf схема.png '),
      text('https://cdn.example/x.png', [link('https://cdn.example/x.png')]), text(' см. '),
      text('https://status.example.com/42', [link('https://status.example.com/42')]), text('.'),
    )));
    expect(wiki('!' + attachment + '|width=300!')).toEqual(doc({type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: attachment}}]}));
  });
  test('mixed nested lists', () => {
    expect(wiki('* раз\n** под\n**# номер\n* два\nпродолжение\n# первый\n#* маркер\n- дефис')).toEqual(doc(
      bullets(
        item(p(text('раз')), bullets(item(p(text('под')), numbers(item(p(text('номер'))))))),
        item(p(text('два'), br, text('продолжение'))),
      ),
      numbers(item(p(text('первый')), bullets(item(p(text('маркер')))))),
      bullets(item(p(text('дефис')))),
    ));
  });
  test('tables with header and data cells', () => {
    expect(wiki('||Склад||Остаток||\n|Подольск|*120*|\n|[Химки|https://h.example] \\| сток|0\\\\шт|')).toEqual(doc({type: 'table', content: [
      {type: 'tableRow', content: [cell('tableHeader', p(text('Склад'))), cell('tableHeader', p(text('Остаток')))]},
      {type: 'tableRow', content: [cell('tableCell', p(text('Подольск'))), cell('tableCell', p(text('120', [strong])))]},
      {type: 'tableRow', content: [
        cell('tableCell', p(text('Химки', [link('https://h.example/')]), text(' | сток'))), cell('tableCell', p(text('0'), br, text('шт'))),
      ]},
    ]}));
  });
  test('code, noformat and quotes', () => {
    expect(wiki('{code:java}\nint a = 1; // *не жирный*\n{code}\n{code:title=Main.sql|language=sql}SELECT 1;{code}\n{code}x{code}\n'
      + '{noformat}\n  {code} как есть\n{noformat}\n{quote}\nцитата _курсив_\n\nвторой абзац\n{quote}\nbq. короткая цитата')).toEqual(doc(
      {type: 'codeBlock', attrs: {language: 'java'}, content: [text('int a = 1; // *не жирный*')]},
      {type: 'codeBlock', attrs: {language: 'sql'}, content: [text('SELECT 1;')]},
      {type: 'codeBlock', content: [text('x')]},
      {type: 'codeBlock', content: [text('  {code} как есть')]},
      {type: 'blockquote', content: [p(text('цитата '), text('курсив', [em])), p(text('второй абзац'))]},
      {type: 'blockquote', content: [p(text('короткая цитата'))]},
    ));
  });
  test('panels and titled panels', () => {
    expect(wiki('{info}Сведения{info}\n{note}\nЗаметка\n{note}\n{warning}Опасно{warning}\n{tip}Совет{tip}\n{panel}Простая{panel}\n'
      + '{panel:title=Важно|bgColor=#FFEBE6}\nТекст\n{panel}\n{expand:title=Подробности}\nСкрыто\n{expand}')).toEqual(doc(
      panel('info', p(text('Сведения'))), panel('note', p(text('Заметка'))), panel('warning', p(text('Опасно'))),
      panel('success', p(text('Совет'))), panel('info', p(text('Простая'))),
      panel('error', p(text('Важно', [strong])), p(text('Текст'))),
      {type: 'expand', attrs: {title: 'Подробности'}, content: [p(text('Скрыто'))]},
    ));
  });
  test('colors snap to the palette, unknown colors keep the text', () => {
    const colored = wikiToDocument('{color:#ff0000}красный{color} {color:green}зелёный{color} {color:#0747A6}синий{color} {color:red;background:url(x)}текст{color}');
    expectValid(colored);
    const marks = (colored.content[0] as {content: {text: string; marks?: {attrs: {color: string}}[]}[]}).content
      .filter((node) => node.marks).map((node) => [node.text, node.marks![0]!.attrs.color]);
    expect(marks).toEqual([['красный', '#bf2600'], ['зелёный', '#006644'], ['синий', '#0747a6']]);
    expect(marks.every(([, color]) => (textColors as readonly string[]).includes(color!))).toBe(true);
    expect(documentToText(colored)).toBe('красный зелёный синий текст');
  });
  test('emoticons and escapes', () => {
    expect(wiki('(/) (x) (!) (?) (i) (y) (n) :) :( ;) :P :D f(x) \\*не жирный\\* \\[x\\] \\{code}')).toEqual(doc(p(
      emoji(':white_check_mark:', '✅'), text(' '), emoji(':x:', '❌'), text(' '), emoji(':warning:', '⚠️'), text(' '),
      emoji(':question:', '❓'), text(' '), emoji(':information_source:', 'ℹ️'), text(' '), emoji(':thumbsup:', '👍'), text(' '),
      emoji(':thumbsdown:', '👎'), text(' '), emoji(':slight_smile:', '🙂'), text(' '), emoji(':slightly_frowning_face:', '🙁'), text(' '),
      emoji(':wink:', '😉'), text(' '), emoji(':stuck_out_tongue:', '😛'), text(' '), emoji(':grinning:', '😀'),
      text(' f(x) *не жирный* [x] {code}'),
    )));
  });
  test('unclosed and unknown macros stay text', () => {
    expect(documentToText(wikiToDocument('{foo}x{foo} {{не закрыт *и тут'))).toBe('{foo}x{foo} {{не закрыт *и тут');
    expect(documentToText(wikiToDocument('{code}\nбез конца'))).toBe('без конца');
  });
  test('structure is valid where wiki nests what the schema does not allow', () => {
    const document = wikiToDocument('{quote}\nh2. Заголовок\n{info}в цитате{info}\n{expand:x}развернуть{expand}\n----\n||a||\n|b|\n{quote}\n* {quote}в списке{quote}');
    expectValid(document);
    expect(documentToText(document)).toBe('Заголовок\nв цитате\nx\nразвернуть\na\nb\n• {quote}в списке{quote}');
  });
});

describe('hostile and pathological wiki', () => {
  test.each([
    ['5000 nested list markers', '*'.repeat(5000) + ' дно'],
    ['5000 nested quotes', '{quote}'.repeat(5000) + 'дно'],
    ['nested panels', '{panel:title=a}\n'.repeat(3000) + 'дно'],
    ['nested colors', '{color:red}'.repeat(3000) + 'дно' + '{color}'.repeat(3000)],
    ['brackets', '['.repeat(5000) + 'дно'],
    ['delimiters', '*a _b -c +d ^e ~f '.repeat(1000) + 'дно'],
    ['long table', '|a|b|\n'.repeat(3000) + 'дно'],
  ])('%s: valid, fast, text kept', (_name, source) => {
    const started = performance.now();
    const document = wikiToDocument(source);
    expect(performance.now() - started).toBeLessThan(1000);
    expectValid(document, true);
    expect(depthOf(document)).toBeLessThanOrEqual(documentLimits.maxDepth);
    expect(documentToText(document)).toContain('дно');
  });
  test('property: random wiki always gives a valid, already normalised document', () => {
    const next = random(7);
    const alphabet = ['*', '_', '-', '+', '^', '~', '??', '{{', '}}', '[', ']', '|', '||', '!', '\\', '\\\\', '\n', '\n\n', ' ', 'h2. ', 'bq. ',
      '{code}', '{code:js}', '{noformat}', '{quote}', '{panel:title=т}', '{panel}', '{info}', '{color:red}', '{color}', '----', '# ', '* ',
      '(/)', ':)', 'а', 'http://x.example', 'javascript:x', '[~accountid:' + member + ']', '!a.png!', '\u0001', '{expand}'];
    for (let round = 0; round < 800; round++) {
      let source = '';
      const length = Math.floor(next() * 50);
      for (let index = 0; index < length; index++) source += pick(next, alphabet);
      const document = wikiToDocument(source);
      const result = checkDocument(document);
      expect(result.ok ? result.document : result.problem, JSON.stringify(source)).toEqual(document);
    }
  });
});

const plain = [
  'Привет! Как дела?', 'Нужно принять поставку до 15:00.', 'Цена 2*3*4 рубля', 'Поле order_item_id пустое', 'Срок: 2026-12-01 — 2026-12-05',
  'Звоните +1 202 555-0104', 'Ну и ладно :)', 'Вопрос (?) открыт', 'C++ и C#', 'Файл C:\\склад\\отчёт.xlsx', 'Шаблон письма {{имя}}, здравствуйте',
  'a | b | c', 'Вариант [да/нет]', 'email ops@example.com', 'Глава h2o и вода', '# Заголовок Markdown', '## План работ', '**жирный** текст',
  '_курсив_ в Markdown', '[ссылка](https://example.com)', '- пункт\n- пункт', '1. один\n2. два', '> цитата из письма', '```\nкод\n```',
  '---', '| Склад | Остаток |\n|---|---|\n| А | 1 |', 'Итого: *важно*', 'Список: * пункт', '![картинка](https://x.example/a.png)',
  'Подпись\n-- \nИван',
];
const markup = [
  'h2. План разгрузки', '{code:sql}\nSELECT 1;\n{code}', '||Склад||Остаток||\n|А|1|', '{panel:title=Важно}\nТекст\n{panel}',
  'Смотрите [регламент|https://wiki.example.com/r]', 'bq. Цитата', '{noformat}\nлог\n{noformat}', '{info}Сведения{info}',
  'Привет [~ivanov], посмотри', '{color:red}Срочно{color}', 'h1. Итоги\n\n* пункт\n* пункт', '{quote}\nписьмо\n{quote}',
];

describe('looksLikeWiki', () => {
  test('ordinary text and Markdown are not wiki', () => {
    expect(plain.length).toBeGreaterThanOrEqual(30);
    expect(plain.filter(looksLikeWiki)).toEqual([]);
  });
  test('typical Jira Data Center markup is wiki', () => expect(markup.filter((value) => !looksLikeWiki(value))).toEqual([]));
});

describe('documentToWiki', () => {
  const representative = doc(
    {type: 'heading', attrs: {level: 2}, content: [text('План'), br, text('выгрузки')]},
    p(text('Срочно', [strong]), text(', '), text('тихо', [em]), text(', '), text('под', [{type: 'underline'}]), text(', '),
      text('старое', [{type: 'strike'}]), text(', x'), text('2', [{type: 'subsup', attrs: {type: 'sup'}}]), text(', H'),
      text('2', [{type: 'subsup', attrs: {type: 'sub'}}]), text('O, '), text('код', [{type: 'code'}]), text(', '),
      text('жир', [strong]), text('ный, '), text('сайт', [link('https://example.com/', 'Подсказка')]), text(', '),
      text('красный', [{type: 'textColor', attrs: {color: '#ff5630'}}]), text(', '),
      text('https://status.example.com', [link('https://status.example.com/')]), text(', '), {type: 'mention', attrs: {id: member}}, text(' '),
      emoji(':thumbsup:', '👍'), text(' '), {type: 'mediaInline', attrs: {type: 'file', id: attachment}}, br,
      text('* не список, *не жирный*, [не ссылка], {code}, (/), h1. нет, http://не-ссылка.example, 2026-12-01, a - b')),
    bullets(item(p(text('раз')), numbers(item(p(text('вложенный'))))), item(p(text('два')))),
    {type: 'blockquote', content: [p(text('цитата'))]},
    {type: 'codeBlock', attrs: {language: 'typescript'}, content: [text('const a = {code: 1};\n// *x*')]},
    {type: 'codeBlock', content: [text('сырой {noformat} текст')]},
    {type: 'rule'},
    ...['info', 'note', 'warning', 'success', 'error'].map((type) => panel(type, p(text('Панель ' + type)))),
    {type: 'expand', attrs: {title: 'Детали'}, content: [p(text('скрыто'))]},
    {type: 'table', content: [
      {type: 'tableRow', content: [cell('tableHeader', p(text('Склад'))), cell('tableHeader', p(text('Остаток')))]},
      {type: 'tableRow', content: [cell('tableCell', p(text('А | Б'))), cell('tableCell', p(text('1'), br, text('шт')))]},
    ]},
    {type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: attachment}}]},
  ) as RichDocument;

  test('wiki round trip keeps every node wiki can express', () => {
    expectValid(representative);
    expect(wikiToDocument(documentToWiki(representative))).toEqual(representative);
  });
  test('property: formatted text with any punctuation survives documentToWiki and back', () => {
    const next = random(1128);
    const alphabet = ['*', '_', '-', '+', '^', '~', '?', '{', '}', '[', ']', '|', '!', '\\', '(', ')', ':', ';', '/', 'x', 'y', 'n', 'i',
      'P', 'D', '&', '#', '<', '>', '`', '.', ',', ' ', 'а', 'б', 'h', '1', 'http://', '&#92;', '{{', 'h1.', '----'];
    const markSets = [[], [], [strong], [em], [strong, em], [{type: 'underline'}], [{type: 'strike'}], [{type: 'subsup', attrs: {type: 'sup'}}],
      [{type: 'code'}], [link('https://e.example/')], [{type: 'textColor', attrs: {color: '#ff5630'}}], [link('https://e.example/'), strong]];
    let checked = 0;
    for (let round = 0; round < 3000; round++) {
      const content = Array.from({length: 1 + Math.floor(next() * 4)}, () => {
        const value = Array.from({length: 1 + Math.floor(next() * 8)}, () => pick(next, alphabet)).join('');
        const marks = pick(next, markSets);
        return marks.length ? text(value, marks) : text(value);
      });
      const result = checkDocument(doc(p(...content)));
      if (!result.ok) continue;
      const nodes = (result.document.content[0] as {content: {text: string; marks?: {type: string}[]}[]}).content;
      const formatted = (node: typeof nodes[number]) => node.marks?.some((mark) => mark.type !== 'link');
      if (nodes.some((node) => (formatted(node) && /^\s|\s$/.test(node.text)) || (node.marks?.length && !node.text.trim())
        || (node.marks?.some((mark) => mark.type === 'code') && node.text.includes('}}')))) continue;
      checked++;
      const wiki = documentToWiki(result.document);
      expect(wikiToDocument(wiki), JSON.stringify(wiki)).toEqual(result.document);
    }
    expect(checked).toBeGreaterThan(1500);
  });
  test('nodes wiki cannot express degrade to readable text', () => {
    const lossy = doc(
      {type: 'taskList', content: [{type: 'taskItem', attrs: {localId: 'a', state: 'DONE'}, content: [text('готово')]}]},
      p({type: 'date', attrs: {timestamp: String(Date.UTC(2026, 11, 1))}}, text(' '), {type: 'status', attrs: {text: 'В работе', color: 'blue'}},
        text(' '), text('фон', [{type: 'backgroundColor', attrs: {color: '#fff0b3'}}]), text(' '), {type: 'emoji', attrs: {shortName: ':truck:', text: '🚚'}}),
      {type: 'orderedList', attrs: {order: 5}, content: [item(p(text('пятый')))]},
    ) as RichDocument;
    expectValid(lossy);
    const back = wikiToDocument(documentToWiki(lossy));
    expectValid(back);
    expect(documentToText(back)).toBe('• ☑ готово\n2026-12-01 В работе фон 🚚\n1. пятый');
  });
});

const xss: [string, string][] = [
  ['javascript: link', '[x|javascript:alert(1)]'],
  ['bare javascript: link', '[javascript:alert(1)]'],
  ['upper case scheme', '[x|JAVASCRIPT:alert(1)]'],
  ['data: link', '[x|data:text/html,<script>alert(1)</script>]'],
  ['vbscript: link', '[x|vbscript:msgbox(1)]'],
  ['data: image', '!data:image/svg+xml,<svg onload=alert(1)>!'],
  ['javascript: image', '!javascript:alert(1)!'],
  ['fullwidth scheme', '[x|ｊａｖａｓｃｒｉｐｔ:alert(1)]'],
  ['zero width in scheme', '[x|java\u200bscript:alert(1)]'],
  ['protocol-relative', '[x|//evil.example]'],
  ['tooltip breaking out', '[x|https://example.com|" onmouseover="alert(1)]'],
  ['css injection in color', '{color:red;background:url(javascript:alert(1))}x{color}'],
  ['expression color', '{color:expression(alert(1))}x{color}'],
  ['markup as code language', '{code:"><script>alert(1)</script>}\nx\n{code}'],
  ['markup in panel title', '{panel:title=<img src=x onerror=alert(1)>|bgColor=url(x)}\nx\n{panel}'],
  ['markup in expand title', '{expand:title=<script>alert(1)</script>}x{expand}'],
  ['nested marks around a bad link', '*_[x|javascript:alert(1)]_*'],
  ['mention with markup', '[~accountid:"><script>alert(1)</script>]'],
  ['attachment traversal', '[^../../etc/passwd] !../../etc/passwd!'],
  ['raw html', '<script>alert(1)</script> <img src=x onerror=alert(1)>'],
];

describe('wiki XSS vectors', () => {
  test('there are at least fifteen vectors', () => expect(xss.length).toBeGreaterThanOrEqual(15));
  test.each(xss)('%s', (_name, source) => {
    const document = wikiToDocument(source);
    expectValid(document);
    const media = {media: (id: string) => ({url: '/api/issues/SHIP-12/attachments/' + id, name: 'файл.png'})};
    assertSafeHtml(documentToHtml(document, media));
    assertSafeHtml(documentToHtml(document, {...media, mail: true}));
    const back = wikiToDocument(documentToWiki(document));
    expectValid(back);
  });
});
