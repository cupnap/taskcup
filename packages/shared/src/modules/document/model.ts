import type {AppLocale} from '../localization/schemas';
import {editorHighlightPalette, editorTextPalette, type DocumentPalette} from './palette';

export const documentVersion = 1 as const;

export const documentLimits = {
  maxDepth: 24,
  maxNodes: 10000,
  maxText: 32_767,
  maxBytes: 512 * 1024,
  maxHref: 2048,
  maxTableColumns: 100,
  maxTableCells: 10000,
} as const;

export const requestLimits = {jsonBytes: documentLimits.maxBytes + 100 * 1024} as const;
export { documentByteLength } from './size';

export const panelTypes = ['info', 'note', 'warning', 'success', 'error'] as const;
export const statusColors = ['neutral', 'purple', 'blue', 'red', 'yellow', 'green'] as const;
export const mediaLayouts = ['center', 'align-start', 'align-end', 'wide', 'full-width'] as const;
export const tableLayouts = ['default', 'wide', 'full-width'] as const;
export const textColors = [
  '#172b4d', '#0747a6', '#008da6', '#006644', '#ff991f', '#bf2600', '#403294',
  '#97a0af', '#4c9aff', '#00b8d9', '#36b37e', '#ffc400', '#ff5630', '#6554c0',
  '#ffffff', '#b3d4ff', '#b3f5ff', '#abf5d1', '#fff0b3', '#ffbdad', '#eae6ff',
] as const;
export const documentTextColors = [...textColors, ...editorTextPalette.map(({light}) => light)] as const;
export const highlightColors = [
  '#dfe1e6', '#b3d4ff', '#b3f5ff', '#abf5d1', '#fff0b3', '#ffbdad', '#eae6ff',
  ...editorHighlightPalette.map(({light}) => light),
] as const;
export const cellColors = ['#ffffff', ...highlightColors] as const;
export const codeLanguages = [
  'plaintext', 'bash', 'c', 'cpp', 'csharp', 'css', 'diff', 'go', 'graphql', 'ini', 'java', 'javascript',
  'json', 'kotlin', 'less', 'lua', 'makefile', 'markdown', 'objectivec', 'perl', 'php', 'python', 'r',
  'ruby', 'rust', 'scss', 'shell', 'sql', 'swift', 'typescript', 'vbnet', 'xml', 'yaml',
] as const;

export type PanelType = typeof panelTypes[number];
export type StatusColor = typeof statusColors[number];
export type CodeLanguage = typeof codeLanguages[number];

export type DocMark =
  | {type: 'strong' | 'em' | 'underline' | 'strike' | 'code'}
  | {type: 'subsup'; attrs: {type: 'sub' | 'sup'}}
  | {type: 'link'; attrs: {href: string; title?: string}}
  | {type: 'textColor'; attrs: {color: string}}
  | {type: 'backgroundColor'; attrs: {color: string}};
export type DocMarkType = DocMark['type'];

export type DocText = {type: 'text'; text: string; marks?: DocMark[]};
export type DocInline =
  | DocText
  | {type: 'hardBreak'}
  | {type: 'mention'; attrs: {id: string; kind?: 'team'}}
  | {type: 'emoji'; attrs: {shortName: string; text?: string}}
  | {type: 'date'; attrs: {timestamp: string}}
  | {type: 'status'; attrs: {text: string; color: StatusColor; palette?: DocumentPalette}}
  | {type: 'mediaInline'; attrs: {type: 'file'; id: string}};

export type DocMedia = {type: 'media'; attrs: {type: 'file'; id: string; alt?: string; width?: number; height?: number}};
export type DocListItem = {type: 'listItem'; content: DocBlock[]};
export type DocTaskItem = {type: 'taskItem'; attrs: {localId: string; state: 'TODO' | 'DONE'}; content?: DocInline[]};
export type DocTaskList = {type: 'taskList'; attrs?: {localId?: string}; content: (DocTaskItem | DocTaskList)[]};
export type DocTableCell = {
  type: 'tableCell' | 'tableHeader';
  attrs?: {colspan?: number; rowspan?: number; background?: string; colwidth?: number[]};
  content: DocBlock[];
};
export type DocTableRow = {type: 'tableRow'; content: DocTableCell[]};
export type DocBlock =
  | {type: 'paragraph'; content?: DocInline[]}
  | {type: 'heading'; attrs: {level: 1 | 2 | 3 | 4 | 5 | 6}; content?: DocInline[]}
  | {type: 'bulletList'; content: DocListItem[]}
  | {type: 'orderedList'; attrs?: {order?: number}; content: DocListItem[]}
  | DocTaskList
  | {type: 'blockquote'; content: DocBlock[]}
  | {type: 'codeBlock'; attrs?: {language?: CodeLanguage}; content?: DocText[]}
  | {type: 'rule'}
  | {type: 'panel'; attrs: {panelType: PanelType; palette?: DocumentPalette}; content: DocBlock[]}
  | {type: 'expand'; attrs?: {title?: string}; content: DocBlock[]}
  | {type: 'table'; attrs?: {isNumberColumnEnabled?: boolean; layout?: typeof tableLayouts[number]}; content: DocTableRow[]}
  | {type: 'mediaSingle'; attrs?: {layout?: typeof mediaLayouts[number]; width?: number}; content: [DocMedia]};

export type RichDocument = {type: 'doc'; version: typeof documentVersion; content: DocBlock[]};
export type DocNode = RichDocument | DocBlock | DocInline | DocListItem | DocTaskItem | DocTableRow | DocTableCell | DocMedia;

export const emptyDocument = (): RichDocument => ({type: 'doc', version: documentVersion, content: []});

export type RenderMedia = {url?: string; name: string; contentType?: string};
export type RenderContext = {
  // Person mentions are looked up by id, team mentions by 'team:' + id.
  mentionName?: (key: string) => string | undefined;
  media?: (id: string) => RenderMedia | undefined;
  // Markdown the text of the document still has, such as a table, is written as it was typed.
  typed?: boolean;
  language?: AppLocale;
  formatDate?: (civilDate: string) => string;
  panelLabel?: (type: PanelType, fallback: string) => string;
};
