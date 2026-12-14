import { Node, mergeAttributes } from '@tiptap/core';
import { statusColors } from '@taskcup/shared';
import { paletteAttribute } from '../palette';

const attr = (name: string, fallback: string | null = null) => ({
  default: fallback,
  parseHTML: (element: HTMLElement) => element.getAttribute('data-' + name) ?? fallback,
  renderHTML: (attributes: Record<string, unknown>) => {
    const value = attributes[name];
    return typeof value === 'string' ? {['data-' + name]: value} : {};
  },
});

function atom(name: string, tag: string) {
  return Node.create({
    name,
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    draggable: false,
    parseHTML() {
      return [{tag: tag + '[data-rt="' + name + '"]'}];
    },
  });
}

export const Mention = atom('mention', 'span').extend({
  addAttributes() {
    return {id: attr('id'), kind: attr('kind'), label: attr('label', '')};
  },
  renderHTML({node, HTMLAttributes}) {
    return ['span', mergeAttributes(HTMLAttributes, {'data-rt': 'mention', class: 'rt-mention'}), '@' + String(node.attrs.label ?? '')];
  },
  renderText({node}) {
    return '@' + String(node.attrs.label ?? '');
  },
});

export const Emoji = atom('emoji', 'span').extend({
  addAttributes() {
    return {shortName: attr('short-name', ':smile:'), text: attr('text')};
  },
  renderHTML({node, HTMLAttributes}) {
    const text = node.attrs.text as string | null;
    return ['span', mergeAttributes(HTMLAttributes, {'data-rt': 'emoji', class: 'rt-emoji', title: node.attrs.shortName as string}),
      text ?? String(node.attrs.shortName)];
  },
  renderText({node}) {
    return (node.attrs.text as string | null) ?? String(node.attrs.shortName);
  },
});

type DateOptions = {format: (timestamp: string) => string};
export const DateNode = atom('date', 'time').extend<DateOptions>({
  addOptions() {
    return {format: (timestamp: string) => new Date(Number(timestamp)).toISOString().slice(0, 10)};
  },
  addAttributes() {
    return {timestamp: attr('timestamp', '0')};
  },
  renderHTML({node, HTMLAttributes}) {
    const timestamp = String(node.attrs.timestamp);
    return ['time', mergeAttributes(HTMLAttributes, {'data-rt': 'date', class: 'rt-date'}), this.options.format(timestamp)];
  },
  renderText({node}) {
    return this.options.format(String(node.attrs.timestamp));
  },
});

export const Status = atom('status', 'span').extend({
  addAttributes() {
    return {
      text: attr('text', ''),
      palette: paletteAttribute,
      color: {
        default: 'neutral',
        parseHTML: (element: HTMLElement) => {
          const color = element.getAttribute('data-color');
          return statusColors.includes(color as typeof statusColors[number]) ? color : 'neutral';
        },
        renderHTML: (attributes: Record<string, unknown>) => ({'data-color': attributes.color}),
      },
    };
  },
  renderHTML({node, HTMLAttributes}) {
    return ['span', mergeAttributes(HTMLAttributes, {'data-rt': 'status', class: 'rt-status'}), String(node.attrs.text)];
  },
  renderText({node}) {
    return String(node.attrs.text);
  },
});

export const MediaInline = atom('mediaInline', 'span').extend({
  addAttributes() {
    return {id: attr('id'), name: attr('name', '')};
  },
  renderHTML({node, HTMLAttributes}) {
    return ['span', mergeAttributes(HTMLAttributes, {'data-rt': 'mediaInline', class: 'rt-file'}), String(node.attrs.name)];
  },
  renderText({node}) {
    return String(node.attrs.name);
  },
});
