import { Node, mergeAttributes } from '@tiptap/core';
import Blockquote from '@tiptap/extension-blockquote';
import { ListItem, TaskItem, TaskList } from '@tiptap/extension-list';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { cellColors, editorHighlightPalette, mediaLayouts, panelTypes, tableLayouts } from '@taskcup/shared';
import { localIdPattern, newLocalId } from '../ids';
import { editorColorCss, paletteAttribute } from '../palette';
import { content } from './content';

const oneOf = <T extends string>(options: readonly T[], value: string | null | undefined, fallback: T | null) =>
  options.includes(value as T) ? value as T : fallback;

export const Panel = Node.create({
  name: 'panel',
  group: 'block',
  content: content.panel,
  defining: true,
  addAttributes() {
    return {
      palette: paletteAttribute,
      panelType: {
        default: 'info',
        parseHTML: (element) => oneOf(panelTypes, element.getAttribute('data-panel-type'), 'info'),
        renderHTML: (attributes) => ({'data-panel-type': attributes.panelType as string}),
      },
    };
  },
  parseHTML() {
    return [{tag: 'div[data-panel-type]'}];
  },
  renderHTML({HTMLAttributes}) {
    return ['div', mergeAttributes(HTMLAttributes, {class: 'rt-panel'}), ['div', {class: 'rt-panel-body'}, 0]];
  },
});

function expandNode(name: 'expand' | 'nestedExpand') {
  return Node.create({
    name,
    group: name === 'expand' ? 'block' : undefined,
    content: content[name],
    defining: true,
    isolating: true,
    addAttributes() {
      return {
        title: {default: '', parseHTML: (element) => element.getAttribute('data-title') ?? '', renderHTML: (attributes) => ({'data-title': attributes.title as string})},
        open: {default: true, rendered: false},
      };
    },
    parseHTML() {
      return [{tag: 'div[data-rt="' + name + '"]'}];
    },
    renderHTML({HTMLAttributes}) {
      return ['div', mergeAttributes(HTMLAttributes, {'data-rt': name, class: 'rt-expand'}), ['div', {class: 'rt-expand-body'}, 0]];
    },
  });
}
export const Expand = expandNode('expand');
export const NestedExpand = expandNode('nestedExpand');

const number = (value: string | null) => {
  const parsed = Number(value);
  return value && Number.isFinite(parsed) ? parsed : null;
};

export const MediaSingle = Node.create({
  name: 'mediaSingle',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return {
      id: {default: null, parseHTML: (element) => element.getAttribute('data-id')},
      name: {default: '', parseHTML: (element) => element.getAttribute('data-name') ?? ''},
      alt: {default: null, parseHTML: (element) => element.getAttribute('data-alt')},
      layout: {default: 'center', parseHTML: (element) => oneOf(mediaLayouts, element.getAttribute('data-layout'), 'center')},
      width: {default: null, parseHTML: (element) => number(element.getAttribute('data-width'))},
      mediaWidth: {default: null, parseHTML: (element) => number(element.getAttribute('data-media-width'))},
      mediaHeight: {default: null, parseHTML: (element) => number(element.getAttribute('data-media-height'))},
    };
  },
  parseHTML() {
    return [{tag: 'div[data-rt="mediaSingle"]'}];
  },
  renderHTML({node}) {
    const {id, name, alt, layout, width, mediaWidth, mediaHeight} = node.attrs as Record<string, string | number | null>;
    const data: Record<string, string> = {'data-rt': 'mediaSingle', class: 'rt-media'};
    for (const [key, value] of Object.entries({id, name, alt, layout, width, 'media-width': mediaWidth, 'media-height': mediaHeight}))
      if (value !== null && value !== undefined && value !== '') data['data-' + key] = String(value);
    return ['div', data, String(name || '')];
  },
});

export const QuoteBlock = Blockquote.extend({content: content.blockquote});
export const ListEntry = ListItem.extend({content: content.listItem});
export const Checklist = TaskList.extend({content: content.taskList});

const uniqueTasks = new PluginKey('rt-unique-tasks');
export const ChecklistItem = TaskItem.extend({
  content: content.taskItem,
  addOptions() {
    return {...this.parent!(), nested: true};
  },
  addAttributes() {
    return {
      ...this.parent?.(),
      localId: {
        default: null,
        keepOnSplit: false,
        parseHTML: (element) => element.getAttribute('data-local-id'),
        renderHTML: (attributes) => attributes.localId ? {'data-local-id': attributes.localId as string} : {},
      },
    };
  },
  addProseMirrorPlugins() {
    return [new Plugin({
      key: uniqueTasks,
      appendTransaction: (transactions, _old, state) => {
        if (!transactions.some((transaction) => transaction.docChanged)) return null;
        const seen = new Set<string>();
        const tr = state.tr;
        state.doc.descendants((node, position) => {
          if (node.type.name !== 'taskItem') return;
          const id = node.attrs.localId as string | null;
          if (id && localIdPattern.test(id) && !seen.has(id)) {
            seen.add(id);
            return;
          }
          const fresh = newLocalId();
          seen.add(fresh);
          tr.setNodeMarkup(position, undefined, {...node.attrs, localId: fresh});
        });
        return tr.docChanged ? tr.setMeta('addToHistory', false) : null;
      },
    })];
  },
});

export const RichTable = Table.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      isNumberColumnEnabled: {default: false, parseHTML: (element) => element.getAttribute('data-number-column') === 'true',
        renderHTML: (attributes) => attributes.isNumberColumnEnabled ? {'data-number-column': 'true'} : {}},
      layout: {default: 'default', parseHTML: (element) => oneOf(tableLayouts, element.getAttribute('data-layout'), 'default'),
        renderHTML: (attributes) => ({'data-layout': attributes.layout as string})},
    };
  },
});

const background = {
  default: null,
  parseHTML: (element: HTMLElement) => oneOf(cellColors, element.getAttribute('data-background')?.toLowerCase(), null),
  renderHTML: (attributes: Record<string, unknown>) => attributes.background
    ? {'data-background': attributes.background as string, style: editorColorCss(attributes.background as string, editorHighlightPalette, '--rt-cell')}
    : {},
};
export const RichCell = TableCell.extend({
  content: content.tableCell,
  addAttributes() {
    return {...this.parent?.(), background};
  },
});
export const RichHeader = TableHeader.extend({
  content: content.tableCell,
  addAttributes() {
    return {...this.parent?.(), background};
  },
});
export { TableRow };
