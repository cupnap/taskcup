import type { Editor } from '@tiptap/core';
import { documentPalette, type PanelType } from '@taskcup/shared';
import type { MessageKey } from '../../i18n';
import type { GlyphName } from './icons';
import dictionary from './messages';

export type PopoverKind = 'link' | 'status' | 'date' | 'emoji' | 'templates' | 'wiki';
export type CommandContext = {
  editor: Editor;
  open: (kind: PopoverKind) => void;
  pickFiles: () => void;
};
export type InsertItem = {
  id: string;
  label: MessageKey;
  hint: MessageKey;
  glyph: GlyphName;
  words: string;
  keys?: string;
  run: (context: CommandContext) => void;
};

const chain = (editor: Editor) => editor.chain().focus();
const panel = (type: PanelType, label: MessageKey): InsertItem => ({
  id: 'panel-' + type, label, hint: 'issues.editor.hint.panel', glyph: type, words: 'panel панель выноска ' + type,
  run: ({editor}) => {
    const attrs = {panelType: type, palette: documentPalette};
    if (editor.isActive('panel')) {
      chain(editor).updateAttributes('panel', attrs).run();
      return;
    }
    if (!chain(editor).wrapIn('panel', attrs).run())
      chain(editor).insertContent({type: 'panel', attrs, content: [{type: 'paragraph'}]}).run();
  },
});

export function todayTimestamp(now = new Date()) {
  return String(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

const headings = ([1, 2, 3, 4, 5, 6] as const).map((level): InsertItem => ({
  id: 'heading' + level, label: ('issues.editor.block.heading' + level) as MessageKey, hint: 'issues.editor.hint.heading',
  glyph: 'textColor', words: 'h' + level + ' heading заголовок', keys: 'Ctrl+Alt+' + level,
  run: ({editor}) => chain(editor).setNode('heading', {level}).run(),
}));

export const insertItems: InsertItem[] = [
  {id: 'paragraph', label: 'issues.editor.block.paragraph', hint: 'issues.editor.hint.paragraph', glyph: 'textColor', words: 'text paragraph текст абзац',
    keys: 'Ctrl+Alt+0', run: ({editor}) => chain(editor).setParagraph().run()},
  ...headings,
  {id: 'bulletList', label: 'issues.editor.block.bulletList', hint: 'issues.editor.hint.bulletList', glyph: 'bulletList',
    words: 'bullet list ul список маркер', keys: 'Ctrl+Shift+8', run: ({editor}) => chain(editor).toggleBulletList().run()},
  {id: 'orderedList', label: 'issues.editor.block.orderedList', hint: 'issues.editor.hint.orderedList', glyph: 'orderedList',
    words: 'numbered ordered list ol список номер', keys: 'Ctrl+Shift+7', run: ({editor}) => chain(editor).toggleOrderedList().run()},
  {id: 'taskList', label: 'issues.editor.block.taskList', hint: 'issues.editor.hint.taskList', glyph: 'taskList',
    words: 'action item task todo checklist чеклист задача пункт действие', keys: '[]', run: ({editor}) => chain(editor).toggleTaskList().run()},
  {id: 'template', label: 'issues.editor.block.template', hint: 'issues.editor.hint.template', glyph: 'template',
    words: 'template checklist шаблон чеклист', run: ({open}) => open('templates')},
  {id: 'table', label: 'issues.editor.block.table', hint: 'issues.editor.hint.table', glyph: 'table', words: 'table grid таблица',
    run: ({editor}) => chain(editor).insertTable({rows: 3, cols: 3, withHeaderRow: true}).run()},
  {id: 'codeBlock', label: 'issues.editor.block.codeBlock', hint: 'issues.editor.hint.codeBlock', glyph: 'codeBlock',
    words: 'code snippet код программа', keys: '```', run: ({editor}) => chain(editor).toggleCodeBlock().run()},
  panel('info', 'issues.editor.block.panelInfo'),
  panel('note', 'issues.editor.block.panelNote'),
  panel('success', 'issues.editor.block.panelSuccess'),
  panel('warning', 'issues.editor.block.panelWarning'),
  panel('error', 'issues.editor.block.panelError'),
  {id: 'blockquote', label: 'issues.editor.block.blockquote', hint: 'issues.editor.hint.blockquote', glyph: 'note',
    words: 'quote blockquote цитата', keys: '>', run: ({editor}) => chain(editor).toggleBlockquote().run()},
  {id: 'expand', label: 'issues.editor.block.expand', hint: 'issues.editor.hint.expand', glyph: 'expand',
    words: 'expand collapse details спойлер раскрыть свернуть', run: ({editor}) => {
      const node = (type: string) => ({type, attrs: {title: '', open: true}, content: [{type: 'paragraph'}]});
      if (!chain(editor).insertContent(node('expand')).run()) chain(editor).insertContent(node('nestedExpand')).run();
    }},
  {id: 'rule', label: 'issues.editor.block.rule', hint: 'issues.editor.hint.rule', glyph: 'rule',
    words: 'divider rule line hr разделитель линия', keys: '---', run: ({editor}) => chain(editor).setHorizontalRule().run()},
  {id: 'media', label: 'issues.editor.block.media', hint: 'issues.editor.hint.media', glyph: 'media',
    words: 'image picture file attachment картинка изображение файл вложение', run: ({pickFiles}) => pickFiles()},
  {id: 'mention', label: 'issues.editor.block.mention', hint: 'issues.editor.hint.mention', glyph: 'mention',
    words: 'mention user people упомянуть пользователь', keys: '@', run: ({editor}) => chain(editor).insertContent('@').run()},
  {id: 'emoji', label: 'issues.editor.block.emoji', hint: 'issues.editor.hint.emoji', glyph: 'emoji',
    words: 'emoji smile эмодзи смайлик', keys: ':', run: ({open}) => open('emoji')},
  {id: 'date', label: 'issues.editor.block.date', hint: 'issues.editor.hint.date', glyph: 'date', words: 'date calendar дата календарь',
    run: ({editor}) => {
      const from = editor.state.selection.from;
      chain(editor).insertContent({type: 'date', attrs: {timestamp: todayTimestamp()}}).setNodeSelection(from).run();
    }},
  {id: 'status', label: 'issues.editor.block.status', hint: 'issues.editor.hint.status', glyph: 'status',
    words: 'status badge label статус метка', run: ({open}) => open('status')},
  {id: 'link', label: 'issues.editor.block.link', hint: 'issues.editor.hint.link', glyph: 'link', words: 'link url ссылка адрес',
    keys: 'Ctrl+K', run: ({open}) => open('link')},
  {id: 'wiki', label: 'issues.editor.block.wiki', hint: 'issues.editor.hint.wiki', glyph: 'wiki',
    words: 'wiki markup jira разметка вики', run: ({open}) => open('wiki')},
];

const names = dictionary as unknown as Record<string, readonly [string, string]>;
const searchText = (item: InsertItem) => {
  const [ru, en] = names[item.label.replace(/^issues\./, '')] ?? ['', ''];
  return (ru + ' ' + en + ' ' + item.words).toLowerCase();
};

export function filterItems(items: InsertItem[], query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  const words = needle.split(/\s+/);
  const matches = items.filter((item) => words.every((word) => searchText(item).includes(word)));
  const starts = matches.filter((item) => searchText(item).split(/[\s«»]+/).some((word) => word.startsWith(words[0]!)));
  return [...starts, ...matches.filter((item) => !starts.includes(item))];
}
