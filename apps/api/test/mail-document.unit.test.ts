import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markdownToDocument, type RichDocument } from '@taskcup/shared';
import { clipDocument } from '../src/modules/mail/document';
import { renderMail, type MailSummary } from '../src/modules/mail/template';

const member = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const removed = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';
const file = '11111111-2222-4333-8444-555555555555';
const lost = '99999999-8888-4777-8666-555555555555';
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content}) as RichDocument;
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};

const issue: MailSummary = {
  key: 'SHIP-41', title: 'Разгрузка фуры', at: new Date('2026-11-28T09:15:00Z'), counts: {created: 1},
  url: 'https://taskcup.example.test/browse/SHIP-41',
};
const context = {
  origin: 'https://taskcup.example.test',
  mentionName: (id: string) => id === member ? 'Ведущий Карандашей' : undefined,
  media: (id: string) => id === file ? {name: 'накладная-№7.png', url: '/browse/SHIP-41', contentType: 'image/png'} : undefined,
};
const plan = doc(
  {type: 'heading', attrs: {level: 2}, content: [text('План разгрузки')]},
  p(text('Согласовать с '), {type: 'mention', attrs: {id: member}}, text(' и '), {type: 'mention', attrs: {id: removed}},
    text(' — '), text('срочно', [{type: 'strong'}]), text(' '), text('<img src=x onerror=alert(1)>', [{type: 'code'}])),
  {type: 'taskList', content: [
    {type: 'taskItem', attrs: {localId: 't1', state: 'TODO'}, content: [text('Проверить пломбы')]},
    {type: 'taskItem', attrs: {localId: 't2', state: 'DONE'}, content: [text('Открыть ворота')]},
  ]},
  {type: 'panel', attrs: {panelType: 'warning'}, content: [p(text('Хрупкий груз', [{type: 'textColor', attrs: {color: '#bf2600'}}]))]},
  {type: 'table', content: [{type: 'tableRow', content: [
    {type: 'tableHeader', attrs: {background: '#fff0b3'}, content: [p(text('Склад'))]},
    {type: 'tableCell', content: [p(text('Подольск-Южный'))]},
  ]}]},
  {type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: file}}]},
  p({type: 'mediaInline', attrs: {type: 'file', id: lost}}, text(' '), text('ссылка', [{type: 'link', attrs: {href: '/browse/SHIP-1'}}])),
);

function created(document: RichDocument) {
  return renderMail({language: 'ru', zone: 'Europe/Athens', digest: false,
    groups: [{...issue, details: [{kind: 'created', actor: 'Архивариус Декораций', document: {document, context}}]}]});
}

test('issue description is rendered from the document with inline mail styles, current names and page links', () => {
  const mail = created(plan);
  assert.match(mail.html, /<h2>План разгрузки<\/h2>/);
  assert.match(mail.html, /<span class="doc-mention" style="[^"]+">@Ведущий Карандашей<\/span>/);
  assert.match(mail.html, /@…/);
  assert.match(mail.html, /<strong>срочно<\/strong>/);
  assert.match(mail.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(mail.html, /<img/);
  assert.match(mail.html, /class="doc-panel doc-panel-warning" style="background:#fffae6;[^"]*"><strong>Внимание<\/strong>/);
  assert.match(mail.html, /style="color:#bf2600;"/);
  assert.match(mail.html, /<th style="border:1px solid #dbe0e6;[^"]*background-color:#fff0b3;"/);
  assert.match(mail.html, /☐<\/span> Проверить пломбы/);
  assert.match(mail.html, /href="https:\/\/taskcup\.example\.test\/browse\/SHIP-41"[^>]*>📎 накладная-№7\.png<\/a>/);
  assert.match(mail.html, /href="https:\/\/taskcup\.example\.test\/browse\/SHIP-1"/);
  assert.match(mail.html, /📎 …/);
  assert.doesNotMatch(mail.html + mail.text, /\/api\/|@\[|\*\*/);
  for (const line of ['План разгрузки', 'Согласовать с @Ведущий Карандашей и @… — срочно <img src=x onerror=alert(1)>',
    '☐ Проверить пломбы', '☑ Открыть ворота', 'Хрупкий груз', 'Склад | Подольск-Южный', 'накладная-№7.png'])
    assert.ok(mail.text.includes(line), line);
});

test('dark mode keeps light document surfaces readable', () => {
  const {html} = created(plan);
  const dark = html.slice(html.indexOf('prefers-color-scheme: dark'), html.indexOf('</style>'));
  for (const selector of ['.doc-panel', '.doc-status', '.doc-code', '.doc-mention', '[style*="background-color"]'])
    assert.ok(dark.includes('.mail-doc ' + selector), selector);
  assert.match(dark, /\.mail-doc \.doc-panel[^{]*\{[^}]*color:\s*#182029 !important/);
});

test('long documents are cut between blocks or inside text, never inside markup, and link to the issue', () => {
  const blocks = Array.from({length: 40}, (_, index) => p(text('Абзац ' + index + ': ' + 'проверка '.repeat(6))));
  const long = doc(...blocks, p(text('ХВОСТ')));
  const mail = created(long);
  assert.ok(!mail.html.includes('ХВОСТ') && !mail.text.includes('ХВОСТ'));
  assert.match(mail.text, /Читать дальше: https:\/\/taskcup\.example\.test\/browse\/SHIP-41/);
  const body = /<div class="mail-doc"[^>]*>([\s\S]*?)<\/div><div style="margin-top:6px">/.exec(mail.html)![1]!;
  assert.equal(body.match(/<p>/g)?.length, body.match(/<\/p>/g)?.length);
  const visible = body.replace(/<[^>]+>/g, '');
  assert.ok(Array.from(visible).length <= 651, String(visible.length));

  const paragraph = doc(p(text('Пролог '), text('я'.repeat(2000), [{type: 'strong'}]), text('ХВОСТ')));
  const clipped = clipDocument(paragraph, 650);
  assert.equal(clipped.truncated, true);
  const html = created(paragraph).html;
  assert.match(html, /<p>Пролог <strong>я+…<\/strong><\/p>/);
  assert.ok(!html.includes('ХВОСТ'));

  const nested = doc({type: 'bulletList', content: [{type: 'listItem', content: [p(text('ж'.repeat(900)))]}]}, p(text('ХВОСТ')));
  assert.match(created(nested).html, /<ul><li><p>ж+…<\/p><\/li><\/ul>/);
  assert.deepEqual(clipDocument(plan, 650), {document: plan, truncated: false});
});

test('legacy Markdown with HTML and script links is rendered as escaped text in both parts', () => {
  const markdown = '<script>alert(1)</script> [опасно](javascript:alert(1)) <b onclick="x()">жирно</b>\n\n**важно**';
  const mail = created(markdownToDocument(markdown));
  assert.doesNotMatch(mail.html, /<script|<b |href="javascript:|onclick="/);
  assert.match(mail.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(mail.html, /<strong>важно<\/strong>/);
  assert.match(mail.text, /^<script>alert\(1\)<\/script> .*опасно/m);
});

test('an empty document leaves only the change heading', () => {
  const mail = created(doc(p()));
  assert.doesNotMatch(mail.html, /class="mail-doc"/);
  assert.match(mail.text, /Архивариус Декораций · Задача создана\n*https:/);
});

const visibleBody = (html: string) => {
  const body = /<div class="mail-doc"[^>]*>([\s\S]*?)<\/div><div style="margin-top:6px">/.exec(html)?.[1] ?? '';
  return body.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, (_m, name: string) => ({amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'"})[name]!);
};

test('expand titles, panel labels, people and file names count towards the preview length', () => {
  const title = 'Отчёт об осмотре: приёмка паллет, контроль пломб и упаковки, сверка накладных на рампе №';
  const expands = doc(...Array.from({length: 10}, (_, index) => ({type: 'expand', attrs: {title: title + (index + 1)}, content: [p(text('Принято'))]})));
  const clipped = clipDocument(expands, 650);
  assert.equal(clipped.truncated, true);
  const mail = created(expands);
  assert.ok(Array.from(visibleBody(mail.html)).length <= 651, String(Array.from(visibleBody(mail.html)).length));
  assert.ok(!mail.html.includes(title + '10'));
  assert.match(mail.html, /Читать дальше/);

  const longName = 'Константин Владиславович Христорождественский-Оболенский ';
  const people: RichDocument = doc(
    ...Array.from({length: 12}, () => ({type: 'panel', attrs: {panelType: 'warning'}, content: [p({type: 'mention', attrs: {id: member}}, text(' проверил'))]})),
    p({type: 'mediaInline', attrs: {type: 'file', id: file}}, text(' ХВОСТ')),
  );
  const named = {...context, mentionName: (id: string) => id === member ? longName.repeat(1) : undefined,
    media: (id: string) => id === file ? {name: 'акт-приёмки-поставки-'.repeat(8) + '.pdf', url: '/browse/SHIP-41'} : undefined};
  const panels = renderMail({language: 'ru', zone: 'Europe/Athens', digest: false,
    groups: [{...issue, details: [{kind: 'created', actor: 'Архивариус Декораций', document: {document: people, context: named}}]}]});
  assert.ok(Array.from(visibleBody(panels.html)).length <= 651, String(Array.from(visibleBody(panels.html)).length));
  assert.ok(!panels.html.includes('ХВОСТ'));
  assert.match(panels.html, /Читать дальше/);

  const files = doc(...Array.from({length: 8}, () => ({type: 'mediaSingle', content: [{type: 'media', attrs: {type: 'file', id: file}}]})));
  const attached = renderMail({language: 'ru', zone: 'Europe/Athens', digest: false,
    groups: [{...issue, details: [{kind: 'created', actor: 'Архивариус Декораций', document: {document: files, context: named}}]}]});
  assert.ok(Array.from(visibleBody(attached.html)).length <= 651, String(Array.from(visibleBody(attached.html)).length));
  assert.match(attached.html, /Читать дальше/);

  const short = doc({type: 'expand', attrs: {title: 'Детали'}, content: [p(text('Принято'))]},
    {type: 'panel', attrs: {panelType: 'info'}, content: [p({type: 'mention', attrs: {id: member}})]});
  assert.deepEqual(clipDocument(short, 650), {document: short, truncated: false});
});
