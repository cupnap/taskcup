import type { AnyExtension } from '@tiptap/core';
import { CodeBlockLowlight } from '@tiptap/extension-code-block-lowlight';
import Link from '@tiptap/extension-link';
import StarterKit from '@tiptap/starter-kit';
import { safeHref } from '@taskcup/shared';
import { lowlight } from '../highlight';
import {
  Checklist, ChecklistItem, Expand, ListEntry, MediaSingle, NestedExpand, Panel, QuoteBlock, RichCell, RichHeader,
  RichTable, TableRow,
} from './blocks';
import { DateNode, Emoji, MediaInline, Mention, Status } from './inline';
import { BackgroundColor, SubSup, TextColor } from './marks';
import { linkAttributes } from '../links';

export type SchemaOptions = {
  formatDate?: (timestamp: string) => string;
  checkboxLabel?: (checked: boolean, text: string) => string;
};

export { linkAttributes } from '../links';

export function schemaExtensions(options: SchemaOptions = {}): AnyExtension[] {
  return [
    StarterKit.configure({
      blockquote: false,
      codeBlock: false,
      listItem: false,
      link: false,
    }),
    Link.extend({inclusive: false}).configure({
      openOnClick: false,
      autolink: true,
      linkOnPaste: true,
      defaultProtocol: 'https',
      HTMLAttributes: linkAttributes,
      isAllowedUri: (url) => safeHref(url) !== null,
      shouldAutoLink: (url) => safeHref(url) !== null,
    }),
    QuoteBlock,
    ListEntry,
    Checklist,
    ChecklistItem.configure({
      a11y: options.checkboxLabel ? {checkboxLabel: (node, checked) => options.checkboxLabel!(checked, node.textContent)} : undefined,
    }),
    CodeBlockLowlight.configure({lowlight, defaultLanguage: null, enableTabIndentation: true, tabSize: 2}),
    Panel,
    Expand,
    NestedExpand,
    MediaSingle,
    RichTable.configure({resizable: true, allowTableNodeSelection: true, cellMinWidth: 96}),
    TableRow,
    RichHeader,
    RichCell,
    Mention,
    Emoji,
    options.formatDate ? DateNode.configure({format: options.formatDate}) : DateNode,
    Status,
    MediaInline,
    TextColor,
    BackgroundColor,
    SubSup,
  ];
}
