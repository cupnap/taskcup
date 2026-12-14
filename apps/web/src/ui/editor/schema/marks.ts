import { Mark, mergeAttributes } from '@tiptap/core';
import { documentTextColors, editorHighlightPalette, editorTextPalette, highlightColors } from '@taskcup/shared';
import { editorColorCss } from '../palette';

function colorMark(name: 'textColor' | 'backgroundColor', palette: readonly string[]) {
  const swatches = name === 'textColor' ? editorTextPalette : editorHighlightPalette;
  const read = (value: string | null) => {
    const color = value?.toLowerCase() ?? '';
    return palette.includes(color) ? color : null;
  };
  return Mark.create({
    name,
    excludes: name,
    addAttributes() {
      return {
        color: {
          default: null,
          parseHTML: (element) => read(element.getAttribute('data-color')),
          renderHTML: (attributes: {color?: string | null}) => attributes.color
            ? {'data-color': attributes.color, style: editorColorCss(attributes.color, swatches, '--rt-color')}
            : {},
        },
      };
    },
    parseHTML() {
      return [{tag: 'span[data-' + name + ']', getAttrs: (element: HTMLElement) => read(element.getAttribute('data-color')) ? null : false}];
    },
    renderHTML({HTMLAttributes}) {
      return ['span', mergeAttributes(HTMLAttributes, {['data-' + name]: '', class: name === 'textColor' ? 'rt-text-color' : 'rt-highlight'}), 0];
    },
  });
}

export const TextColor = colorMark('textColor', documentTextColors);
export const BackgroundColor = colorMark('backgroundColor', highlightColors);

export const SubSup = Mark.create({
  name: 'subsup',
  excludes: 'subsup',
  addAttributes() {
    return {type: {default: 'sub', parseHTML: (element) => element.tagName.toLowerCase() === 'sup' ? 'sup' : 'sub', renderHTML: () => ({})}};
  },
  parseHTML() {
    return [{tag: 'sub'}, {tag: 'sup'}];
  },
  renderHTML({mark, HTMLAttributes}) {
    return [mark.attrs.type === 'sup' ? 'sup' : 'sub', HTMLAttributes, 0];
  },
  addKeyboardShortcuts() {
    const toggle = (type: 'sub' | 'sup') => () => {
      const active = this.editor.getAttributes('subsup').type === type && this.editor.isActive('subsup');
      return active
        ? this.editor.chain().focus().unsetMark('subsup').run()
        : this.editor.chain().focus().setMark('subsup', {type}).run();
    };
    return {'Mod-,': toggle('sub'), 'Mod-.': toggle('sup')};
  },
});
