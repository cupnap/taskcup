import { expect } from 'vitest';
import { mentionRanges } from '../src/modules/notification/mentions';

export const member = '6f1c2b8e-3d4a-4b5c-9d6e-7f8091a2b3c4';
export const manager = 'a3b5c7d9-1e2f-4a6b-8c0d-2e4f6a8b0c1d';
export const missing = '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a';
export const attachment = '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b';
const names = new Map([[member, 'Соавтор Документа'], [manager, 'Соавтор Извещений']]);
export const unavailable = 'Недоступный пользователь';
export const mentionName = (id: string) => names.get(id) ?? unavailable;

type Element = {type: string; props: unknown};
type ReactModule = {createElement: (type: unknown, props: unknown, ...children: unknown[]) => Element};
type AnchorProps = {node?: {position?: {start: {offset?: number}}}; href?: string};
type MarkdownProps = {children: string; components?: {a: (props: AnchorProps) => Element}};
const web = '../../../apps/web/node_modules/';
const load = async <T>(path: string) => (await import(/* @vite-ignore */ web + path)) as T;
const [{createElement}, {default: Markdown}, {renderToStaticMarkup}] = await Promise.all([
  load<ReactModule>('react/index.js'),
  load<{default: (props: MarkdownProps) => Element}>('react-markdown/index.js'),
  load<{renderToStaticMarkup: (element: Element) => string}>('react-dom/server.node.js'),
]);

// The legacy IssueMarkdown renderer, verbatim apart from JSX: mentions become a placeholder link replaced by a name.
export function legacyMarkdownHtml(text: string) {
  const ranges = mentionRanges(text);
  if (!ranges.length) return renderToStaticMarkup(createElement(Markdown, {children: text}));
  const positions = new Map<number, string>();
  let markdown = '';
  let previousEnd = 0;
  for (const {id, start, end} of ranges) {
    markdown += text.slice(previousEnd, start);
    positions.set(markdown.length, names.get(id) ?? unavailable);
    markdown += '[@](#mention)';
    previousEnd = end;
  }
  markdown += text.slice(previousEnd);
  const props: MarkdownProps = {children: markdown, components: {a: ({node, ...props}) => {
    const start = node?.position?.start.offset;
    const label = start === undefined ? undefined : positions.get(start);
    return label !== undefined && props.href === '#mention'
      ? createElement('span', {className: 'issue-mention'}, '@' + label)
      : createElement('a', props);
  }}};
  return renderToStaticMarkup(createElement(Markdown, props));
}

const entities: Record<string, string> = {amp: '&', lt: '<', gt: '>', quot: '"', '#x27': "'", '#39': "'"};
const decode = (value: string) => value.replace(/&(amp|lt|gt|quot|#x27|#39);/g, (_match, name: string) => entities[name]!);
const attribute = (attrs: string, name: string) => {
  const match = new RegExp('\\s' + name + '="([^"]*)"').exec(attrs);
  return match ? decode(match[1]!) : undefined;
};
const blockTags = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'hr', 'div']);

// What a reader saw in the legacy issue card, with list markers written the way documentToText writes them.
export function renderedText(html: string) {
  const out: string[] = [];
  const lists: {ordered: boolean; next: number}[] = [];
  for (const match of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*?)\/?>|([^<]+)/g)) {
    const [, close, tag, attrs = '', text] = match;
    if (text !== undefined) {
      out.push(decode(text));
      continue;
    }
    if (close) {
      if (tag === 'ul' || tag === 'ol') lists.pop();
      if (blockTags.has(tag!) || tag === 'li' || tag === 'ul' || tag === 'ol') out.push('\n');
      continue;
    }
    if (tag === 'ul' || tag === 'ol') lists.push({ordered: tag === 'ol', next: Number(attribute(attrs, 'start') ?? 1)});
    if (tag === 'li') {
      const list = lists.at(-1)!;
      out.push('\n' + (list.ordered ? list.next++ + '. ' : '• '));
    }
    if (tag === 'br') out.push('\n');
    if (tag === 'img') {
      const src = attribute(attrs, 'src') ?? '';
      out.push(src.startsWith('/api/issues/') ? '\n' : attribute(attrs, 'alt') || (/^https?:/i.test(src) ? src : ''));
    }
    if (blockTags.has(tag!) || tag === 'ul' || tag === 'ol') out.push('\n');
  }
  return out.join('');
}

export const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

const allowedTags = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr', 'strong', 'em', 'u', 's',
  'sub', 'sup', 'a', 'span', 'div', 'table', 'tbody', 'tr', 'td', 'th', 'img', 'br', 'details', 'summary', 'time', 'figure',
]);
const allowedAttributes = new Set(['href', 'title', 'class', 'style', 'colspan', 'rowspan', 'src', 'alt', 'width', 'start', 'datetime', 'rel', 'target', 'data-state']);
export function assertSafeHtml(html: string) {
  const tag = /<(\/?)([a-z0-9]+)((?:\s+[a-z-]+="[^"<>]*")*)\s*(\/?)>/gy;
  let index = 0;
  const tags: string[] = [];
  while (index < html.length) {
    const next = html.indexOf('<', index);
    if (next < 0) break;
    tag.lastIndex = next;
    const match = tag.exec(html);
    expect(match, 'unexpected markup at ' + html.slice(next, next + 60)).not.toBeNull();
    const [whole, , name, attributes] = match!;
    tags.push(whole!.replace(/="[^"]*"/g, '=""'));
    expect(allowedTags.has(name!), 'tag ' + name).toBe(true);
    for (const [, key, value] of attributes!.matchAll(/\s+([a-z-]+)="([^"]*)"/g)) {
      expect(allowedAttributes.has(key!), 'attribute ' + key).toBe(true);
      if (key === 'href') expect(value).toMatch(/^(https?:\/\/[^/]|mailto:|\/(?![/\\])|#)/);
      if (key === 'src') expect(value).toMatch(/^\/api\//);
      if (key === 'style') expect(value).toMatch(/^([a-z-]+:[#a-z0-9 .,%-]+;)*$/);
    }
    index = tag.lastIndex;
  }
  expect(tags.join('')).not.toMatch(/javascript:|vbscript:|data:|<script|<svg|<iframe|\son[a-z]+=/i);
}

export function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const pick = <T>(next: () => number, items: readonly T[]) => items[Math.floor(next() * items.length)]!;

export function depthOf(root: {content?: unknown[]}) {
  let deepest = 0;
  const stack: [{content?: unknown[]}, number][] = [[root, 0]];
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    deepest = Math.max(deepest, depth);
    for (const child of node.content ?? []) stack.push([child as {content?: unknown[]}, depth + 1]);
  }
  return deepest;
}

export const file = '/api/issues/SHIP-12/attachments/' + attachment;

// Legacy Markdown descriptions and comments as people actually wrote them: CommonMark without GFM.
export const corpus: [name: string, markdown: string][] = [
  ['простой абзац', 'Нужно принять поставку от условного поставщика до 15:00 и разместить на стеллаже Б-12.'],
  ['чеклист склада маркерами', 'Перед отгрузкой:\n\n- проверить пломбы на фуре\n- сверить количество паллет с накладной\n* распечатать ТТН в двух экземплярах\n+ сфотографировать груз'],
  ['нумерация с третьего пункта', '3. Взвесить паллету\n4. Обмотать стрейч-плёнкой\n5. Наклеить этикетку **«Хрупкое»**'],
  ['вложенные списки', '1. Приёмка\n   - пересчёт мест\n   - осмотр упаковки\n     1. вмятины\n     2. следы влаги\n2. Размещение\n   - зона А\n   - зона Б'],
  ['свободный список с абзацами', '- Первый пункт с пояснением.\n\n  Второй абзац того же пункта.\n\n- Второй пункт\n\n  > цитата из письма поставщика'],
  ['блок SQL', 'Запрос для сверки остатков:\n\n```sql\nSELECT sku, sum(qty) AS остаток\nFROM stock\nWHERE warehouse_id = 3\nGROUP BY sku;\n```'],
  ['блок с неизвестным языком', '```1c\nПроцедура ПриЗаписи(Отказ)\n    Сообщить("Запись");\nКонецПроцедуры\n```'],
  ['отступной код', 'Лог ошибки:\n\n    ERROR 2026-11-03 12:01:44 [worker-3] timeout after 30000ms\n    at Scanner.read (scanner.js:118)\n\nПосле этого сканер завис.'],
  ['таблица текстом', '| Склад | Остаток | Ответственный |\n|---|---|---|\n| Подольск | 120 | Кладовщик |\n| Химки | 0 | — |'],
  ['письмо с цитатами', 'Добрый день!\n\n> Коллеги, поставка задерживается на два дня.\n>\n>> Когда будет новая дата?\n>> С уважением, склад\n\nОтвечаю: новая дата — 18 ноября.'],
  ['заголовки setext', 'Итоги инвентаризации\n====================\n\nРасхождения\n-----------\n\nНайдено 3 позиции.'],
  ['заголовки ATX с закрывающими решётками', '# Возврат партии #\n\n## Причины ##\n\n### Брак упаковки\n\n#### Детали\n\n##### Уровень 5\n\n###### Уровень 6'],
  ['сочетания выделения', '***Срочно*** и **_важно_**, а также *__очень__* и **жирный *курсив внутри* текст**.'],
  ['встроенный код с обратными кавычками', 'Команда ``git log --format=`%h` `` и `make test-api`, файл `config.yml`.'],
  ['ссылки с заголовком', 'См. [регламент приёмки](https://wiki.example.com/приёмка "Регламент v2") и [карточку](/browse/SHIP-12).'],
  ['ссылки по определению', 'Тариф описан в [договоре][dogovor], а адреса — [здесь][Адреса].\n\n[dogovor]: https://docs.example.com/contract.pdf "Договор"\n[адреса]: https://maps.example.com/sklady\n[dogovor]: https://evil.example.com/second'],
  ['автоссылки', 'Пишите на <logistics@example.com> или смотрите <https://status.example.com/incidents/42>.'],
  ['небезопасная ссылка', 'Не нажимайте [вот это](javascript:alert(document.cookie)) и [это](data:text/html;base64,PHNjcmlwdD4=).'],
  ['внешняя картинка', 'Схема проезда: ![карта склада](https://maps.example.com/sklad.png "Карта") и ![](https://cdn.example.com/x.png)'],
  ['вложение картинкой', 'Фото повреждения:\n\n![вмятина на коробке](' + file + ')\n\nКоробка №4.'],
  ['вложение в середине абзаца', 'До ![фото](' + file + ') после.'],
  ['HTML-блок', '<div align="center">\n<b>Внимание</b>: склад закрыт\n</div>\n\nОткроется в понедельник.'],
  ['встроенный HTML', 'Проверить <b>вес</b> и <span style="color:red">габариты</span>.<br>Новая строка?'],
  ['HTML-комментарий', '<!-- черновик -->\nПеред отправкой убрать комментарий.'],
  ['сущности', '&laquo;Пример компании&raquo; &amp; партнёры &copy; 2026, код &#x41;&#66;, пробел&nbsp;неразрывный, &unknown; остаётся.'],
  ['экранирование', 'Не список: \\- пункт, не жирный: \\*\\*текст\\*\\*, решётка \\# и скобки \\[x\\], слэш \\\\ конец.'],
  ['жёсткие переносы', 'Адрес доставки:  \nг. Подольск,\\\nул. Складская, д. 7'],
  ['мягкие переносы', 'Пример Кладовщика\nСтарший кладовщик\nтел. +1 202 555-0104'],
  ['разделители', 'Часть 1\n\n***\n\nЧасть 2\n\n- - -\n\nЧасть 3\n\n___'],
  ['упоминания', 'Прошу @[' + member + '] проверить, а **@[' + manager + ']** согласовать.\n\n- ответственный: @[' + member + ']'],
  ['упоминания в коде и ссылках', 'Это не упоминания: `@[' + member + ']` и [@[' + manager + ']](https://example.com/u).'],
  ['экранированное упоминание', 'Шаблон: \\@[' + member + '] и @\\[' + manager + '\\], но \\\\@[' + member + '] — да.'],
  ['упоминание недоступного', 'Передать @[' + missing + '] документы.'],
  ['синтаксис задач без GFM', '- [ ] заказать плёнку\n- [x] вызвать погрузчик'],
  ['зачёркивание без GFM', 'Срок ~~пятница~~ понедельник.'],
  ['цитата со списком и кодом', '> Шаги воспроизведения:\n> 1. открыть ТСД\n> 2. отсканировать `EAN-13`\n>\n> ```\n> Error: code 17\n> ```'],
  ['список с цитатой и заголовком', '- # Заголовок в пункте\n- > цитата в пункте\n- ---\n- обычный'],
  ['нумерация со скобкой', '1) позвонить перевозчику\n2) отправить претензию'],
  ['пустой текст', ''],
  ['только пробелы', '   \n\n  \t '],
  ['эмодзи и спецсимволы', 'Груз 🚚 прибыл 👍 — проверка 100% ✓; «кавычки», „лапки“, № 5, ½ паллеты, × 3.'],
  ['подпись письма', 'Спасибо!\n\n-- \nПример Отправителя\nПример компании'],
  ['лог с подчёркиваниями и звёздочками', 'Поле order_item_id пусто, формула 2*3*4 = 24, путь C:\\склад\\отчёт_2026.xlsx, маска *.csv'],
  ['голый URL', 'Ссылка без скобок https://example.com/track?id=42&lang=ru остаётся текстом.'],
  ['заголовок в цитате', '> ## Решение\n> Принять партию с актом.'],
  ['ленивое продолжение цитаты', '> Первая строка цитаты\nпродолжение без маркера'],
  ['переводы строк CRLF', 'Строка один\r\nСтрока два\r\n\r\nАбзац'],
  ['табуляция в списке', '-\tпервый\n-\tвторой'],
  ['картинка внутри ссылки', '[![логотип](https://example.com/logo.png)](https://example.com)'],
  ['пустые пункты', '-\n- \n- третий'],
  ['длинное описание', ('Абзац про поставку №' + 'X'.repeat(3) + ' с деталями. ').repeat(40)],
];
